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
const topTypesUrl = asModule(await compile("../lib/classroom-types.ts"));
const topPollingUrl = asModule(await compile("../lib/classroom-polling.ts"));
const topSemanticUrl = asModule(await compile("../lib/semantic-translation.ts"));
const topClientUrl = asModule(
  (await compile("../lib/classroom-client.ts"))
    .replace(
      'from "./abortable-sleep"',
      "from " + JSON.stringify(abortableSleepUrl),
    )
    .replace('from "./classroom-types"', "from " + JSON.stringify(topTypesUrl))
    .replace('from "./classroom-polling"', "from " + JSON.stringify(topPollingUrl))
    .replace(
      'from "./semantic-translation"',
      "from " + JSON.stringify(topSemanticUrl),
    ),
);
const chunksUrl = asModule(
  (await compile("../lib/gemini-chunks.ts"))
    .replace(
      'from "./abortable-sleep"',
      "from " + JSON.stringify(abortableSleepUrl),
    )
    .replace('from "./classroom-types"', "from " + JSON.stringify(topTypesUrl))
    .replace('from "./mic-capture"', "from " + JSON.stringify(micUrl))
    .replace('from "./retry-after"', "from " + JSON.stringify(retryAfterUrl)),
);
const { MAX_JOB_PCM_BYTES, wavBase64 } = await import(chunksUrl);
const streamProcessorUrl = asModule(
  (await compile("../lib/media-stream-processor.ts")).replace(
    'from "./gemini-chunks"',
    "from " + JSON.stringify(chunksUrl),
  ),
);
const demuxerUrl = asModule(await compile("../lib/media-demuxer.ts"));
const decodeEngineUrl = asModule(
  (await compile("../lib/media-decode-engine.ts"))
    .replace('from "./media-demuxer"', "from " + JSON.stringify(demuxerUrl))
    .replace(
      'from "./media-stream-processor"',
      "from " + JSON.stringify(streamProcessorUrl),
    ),
);
const { runStreamingDecode, WebCodecsUnsupportedError } =
  await import(decodeEngineUrl);
const compiledMediaImportUrl = asModule(
  (await compile("../lib/media-import.ts"))
    .replace(
      'from "./abortable-sleep"',
      "from " + JSON.stringify(abortableSleepUrl),
    )
    .replace('from "./classroom-client"', "from " + JSON.stringify(topClientUrl))
    .replace('from "./classroom-types"', "from " + JSON.stringify(topTypesUrl))
    .replace('from "./gemini-chunks"', "from " + JSON.stringify(chunksUrl))
    .replace(
      'from "./media-decode-engine"',
      "from " + JSON.stringify(decodeEngineUrl),
    )
    .replace('from "./media-demuxer"', "from " + JSON.stringify(demuxerUrl))
    .replace(
      'from "./media-stream-processor"',
      "from " + JSON.stringify(streamProcessorUrl),
    )
    .replace('from "./mic-capture"', "from " + JSON.stringify(micUrl))
    .replace('from "./retry-after"', "from " + JSON.stringify(retryAfterUrl)),
);
const mediaImport = await import(compiledMediaImportUrl);

const {
  IMPORT_SAMPLE_RATE,
  IMPORT_BYTES_PER_SECOND,
  IMPORT_CHUNK_SECONDS,
  MAX_IMPORT_FILE_BYTES,
  MAX_IMPORT_DURATION_SECONDS,
  MAX_FALLBACK_DECODED_PCM_BYTES,
  validateMediaFile,
  deriveClassroomTitle,
  formatFileSize,
  formatMediaDuration,
  float32ToInt16Pcm,
  decodeAndResampleMedia,
  slicePcmIntoChunks,
  transcribeMediaChunks,
  probeMediaDuration,
  estimateChunkCount,
  openMediaChunkStream,
  primeMediaChunkStream,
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

async function loadRecordsMediaImport(options = {}) {
  const typesUrl = asModule(await compile("../lib/classroom-types.ts"));
  const pollingUrl = asModule(await compile("../lib/classroom-polling.ts"));
  const semanticUrl = asModule(await compile("../lib/semantic-translation.ts"));
  const clientUrl = asModule(
    (await compile("../lib/classroom-client.ts"))
      .replace(
        'from "./abortable-sleep"',
        "from " + JSON.stringify(abortableSleepUrl),
      )
      .replace('from "./classroom-types"', "from " + JSON.stringify(typesUrl))
      .replace('from "./classroom-polling"', "from " + JSON.stringify(pollingUrl))
      .replace(
        'from "./semantic-translation"',
        "from " + JSON.stringify(semanticUrl),
      ),
  );
  const streamUrl = asModule(await compile("../lib/translation-stream.ts"));
  const streamingClientUrl = asModule(
    (await compile("../lib/streaming-client.ts"))
      .replace('from "./classroom-client"', "from " + JSON.stringify(clientUrl))
      .replace(
        'from "./translation-stream"',
        "from " + JSON.stringify(streamUrl),
      ),
  );
  const translationClientUrl = asModule(
    (await compile("../lib/translation-client.ts"))
      .replace('from "./classroom-client"', "from " + JSON.stringify(clientUrl))
      .replace(
        'from "./streaming-client"',
        "from " + JSON.stringify(streamingClientUrl),
      )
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
  const segmentSyncUrl =
    options.segmentSyncUrl ?? asModule(await compile("../lib/segment-sync.ts"));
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
      .replace(
        'from "./abortable-sleep"',
        "from " + JSON.stringify(abortableSleepUrl),
      )
      .replace('from "./classroom-client"', "from " + JSON.stringify(clientUrl))
      .replace('from "./classroom-types"', "from " + JSON.stringify(typesUrl))
      .replace('from "./gemini-chunks"', "from " + JSON.stringify(chunksUrl))
      .replace(
        'from "./media-decode-engine"',
        "from " + JSON.stringify(decodeEngineUrl),
      )
      .replace('from "./media-demuxer"', "from " + JSON.stringify(demuxerUrl))
      .replace(
        'from "./media-stream-processor"',
        "from " + JSON.stringify(streamProcessorUrl),
      )
      .replace('from "./mic-capture"', "from " + JSON.stringify(micUrl))
      .replace('from "./retry-after"', "from " + JSON.stringify(retryAfterUrl)),
  );
  const audioStoreStubUrl = asModule(`
    export function getClassroomAudioStore() {
      return {
        async saveMediaBlob() { return { ok: true, totalBytes: 0 }; },
        async updateSessionDuration() {},
      };
    }
  `);
  const translationRequestUrl = asModule(
    (await compile("../lib/translation-request.ts"))
      .replace(
        'from "./translation-client"',
        "from " + JSON.stringify(translationClientUrl),
      )
      .replace(
        'from "./translation-config"',
        "from " + JSON.stringify(translationConfigUrl),
      ),
  );
  const recordsImportCode = (await compile("../lib/records-media-import.ts"))
    .replace('from "@/lib/audio-store"', "from " + JSON.stringify(audioStoreStubUrl))
    .replace(
      'from "@/lib/abortable-sleep"',
      "from " + JSON.stringify(abortableSleepUrl),
    )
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
    .replace('from "@/lib/retry-after"', "from " + JSON.stringify(retryAfterUrl))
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
      'from "@/lib/semantic-translation"',
      "from " + JSON.stringify(semanticUrl),
    )
    .replace(
      'from "@/lib/translation-key-pool"',
      "from " + JSON.stringify(keyPoolUrl),
    )
    .replace(
      'from "@/lib/translation-request"',
      "from " + JSON.stringify(translationRequestUrl),
    );
  const [recordsMod, journalMod, semanticMod] = await Promise.all([
    import(asModule(recordsImportCode)),
    import(segmentJournalUrl),
    import(semanticUrl),
  ]);
  return { ...recordsMod, ...journalMod, ...semanticMod };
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
  const mediaImportUrl = compiledMediaImportUrl;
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
    assert.equal(
      trResult.failedTranslations,
      1,
      "untranslated persisted segment must be reconciled into failedTranslations on cancel",
    );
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

// ---------------------------------------------------------------------------
// Helpers to synthesize real container headers/streams for bounded-memory tests
// ---------------------------------------------------------------------------

function buildMp3CbrFrame(bitrateIdx = 9 /* 128 kbps */, srIdx = 1 /* 48 kHz */) {
  const bitrates = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
  const sampleRates = [44100, 48000, 32000];
  const bitrateBps = bitrates[bitrateIdx] * 1000;
  const sampleRate = sampleRates[srIdx];
  const b0 = 0xff;
  const b1 = 0xfb; // sync + MPEG1 + Layer III + no CRC
  const b2 = ((bitrateIdx & 0x0f) << 4) | ((srIdx & 0x03) << 2);
  const b3 = 0x00; // stereo
  const frameLen = Math.floor((144 * bitrateBps) / sampleRate);
  const frame = new Uint8Array(frameLen);
  frame[0] = b0;
  frame[1] = b1;
  frame[2] = b2;
  frame[3] = b3;
  return frame;
}

function createVirtualSliceFile({ name, type, size, readRange, onFullRead }) {
  return {
    name,
    type,
    size,
    slice(start = 0, end = size) {
      const s = Math.max(0, Math.min(size, start));
      const e = Math.max(s, Math.min(size, end));
      return {
        async arrayBuffer() {
          const bytes = readRange(s, e);
          return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        },
      };
    },
    async arrayBuffer() {
      onFullRead?.();
      throw new Error("Unexpected full-file arrayBuffer() read");
    },
  };
}

function buildWavBytes({ sampleRate, channels, durationSeconds, frequencyHz = 440 }) {
  const totalFrames = Math.round(sampleRate * durationSeconds);
  const dataBytes = totalFrames * channels * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const writeStr = (off, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  for (let i = 0; i < totalFrames; i++) {
    const sample = Math.round(
      Math.sin((2 * Math.PI * frequencyHz * i) / sampleRate) * 16000,
    );
    for (let c = 0; c < channels; c++) {
      view.setInt16(offset, sample, true);
      offset += 2;
    }
  }
  return new Uint8Array(buf);
}

test("probeMediaDuration rejects a 3-hour 128 kbps MP3 (165 MiB) with reliable Info/Xing metadata pre-decode with zero full-file read and zero PCM allocation", async () => {
  const threeHoursSeconds = 3 * 60 * 60;
  const virtualSize = Math.floor((128000 / 8) * threeHoursSeconds); // ~172.8 MB (< 200 MiB)
  const frame = buildMp3CbrFrame(9, 1); // 128 kbps, 48 kHz, 384 bytes
  const firstFrame = frame.slice();
  // MPEG1 stereo sideInfo = 32 bytes -> Info/Xing header at offset 4 + 32 = 36
  const totalFrames = Math.round((threeHoursSeconds * 48000) / 1152); // 450,000 frames
  firstFrame[36] = 0x49; // 'I'
  firstFrame[37] = 0x6e; // 'n'
  firstFrame[38] = 0x66; // 'f'
  firstFrame[39] = 0x6f; // 'o'
  new DataView(firstFrame.buffer).setUint32(40, 0x01, false); // frames flag
  new DataView(firstFrame.buffer).setUint32(44, totalFrames, false);
  let fullReadCalled = false;
  let audioCtxConstructed = false;
  let audioDecoderConstructed = false;

  const virtualThreeHourMp3 = createVirtualSliceFile({
    name: "three-hour-lecture.mp3",
    type: "audio/mpeg",
    size: virtualSize,
    readRange(start, end) {
      const out = new Uint8Array(end - start);
      for (let i = 0; i < out.length; i++) {
        const pos = start + i;
        out[i] = pos < firstFrame.length ? firstFrame[pos] : frame[pos % frame.length];
      }
      return out;
    },
    onFullRead() {
      fullReadCalled = true;
    },
  });

  const t0 = performance.now();
  const probed = await probeMediaDuration(virtualThreeHourMp3, {
    disableHtmlAudioFallback: true,
  });
  assert.equal(probed.container, "mp3");
  assert.equal(probed.durationReliable, true);
  assert.ok(
    Math.abs(probed.durationSeconds - threeHoursSeconds) < 1,
    `expected ~${threeHoursSeconds}s, got ${probed.durationSeconds}`,
  );

  await assert.rejects(
    () =>
      openMediaChunkStream(virtualThreeHourMp3, {
        disableHtmlAudioFallback: true,
        useWorker: false,
        AudioContextCtor: class {
          constructor() {
            audioCtxConstructed = true;
          }
        },
        AudioDecoderCtor: class {
          constructor() {
            audioDecoderConstructed = true;
          }
        },
      }),
    /上限/,
  );
  const elapsedMs = performance.now() - t0;

  assert.equal(fullReadCalled, false, "must never read full 165 MiB file before rejecting");
  assert.equal(audioCtxConstructed, false, "must never instantiate AudioContext");
  assert.equal(audioDecoderConstructed, false, "must never instantiate AudioDecoder");
  assert.ok(elapsedMs < 1000, `expected <1s rejection, took ${elapsedMs.toFixed(1)}ms`);
});

test("probeMediaDuration parses WAV, MP4/M4A, FLAC, Ogg Opus, and WebM metadata headers via bounded slices", async () => {
  // 1. MP4 (ftyp + moov/mvhd v0: timescale=1000, duration=3600000 -> 3600s)
  const mp4 = new Uint8Array(8 + 8 + 8 + 24);
  const mp4View = new DataView(mp4.buffer);
  const put4 = (arr, off, s) => {
    for (let i = 0; i < 4; i++) arr[off + i] = s.charCodeAt(i);
  };
  mp4View.setUint32(0, 8, false);
  put4(mp4, 4, "ftyp");
  mp4View.setUint32(8, 8 + 8 + 24, false);
  put4(mp4, 12, "moov");
  mp4View.setUint32(16, 8 + 24, false);
  put4(mp4, 20, "mvhd");
  mp4View.setUint32(24 + 12, 1000, false); // timescale
  mp4View.setUint32(24 + 16, 3600000, false); // 3600s
  const mp4File = createVirtualSliceFile({
    name: "lecture.m4a",
    type: "audio/mp4",
    size: mp4.length,
    readRange: (s, e) => mp4.subarray(s, e),
  });
  const mp4Info = await probeMediaDuration(mp4File, { disableHtmlAudioFallback: true });
  assert.equal(mp4Info.container, "mp4");
  assert.equal(mp4Info.durationSeconds, 3600);

  // 2. FLAC (fLaC + STREAMINFO: 48 kHz, 2ch, 48000 * 600 samples -> 600s)
  const flac = new Uint8Array(42);
  put4(flac, 0, "fLaC");
  flac[4] = 0x80; // last=1, type=0
  flac[7] = 34;
  // sampleRate=48000 (0x0BB80): bits [0..19] of bytes 18..20
  const sr = 48000;
  flac[18] = (sr >> 12) & 0xff;
  flac[19] = (sr >> 4) & 0xff;
  flac[20] = ((sr & 0x0f) << 4) | ((2 - 1) << 1);
  const flacSamples = 48000 * 600;
  new DataView(flac.buffer).setUint32(22, flacSamples >>> 0, false);
  const flacFile = createVirtualSliceFile({
    name: "lecture.flac",
    type: "audio/flac",
    size: flac.length,
    readRange: (s, e) => flac.subarray(s, e),
  });
  const flacInfo = await probeMediaDuration(flacFile, { disableHtmlAudioFallback: true });
  assert.equal(flacInfo.container, "flac");
  assert.equal(flacInfo.durationSeconds, 600);

  // 3. Ogg Opus (head page with OpusHead + tail page with granule_position = 48000 * 120)
  const ogg = new Uint8Array(128);
  const oggView = new DataView(ogg.buffer);
  put4(ogg, 0, "OggS");
  ogg[26] = 1;
  ogg[27] = 19;
  put4(ogg, 28, "Opus");
  put4(ogg, 32, "Head");
  ogg[37] = 2; // channels
  oggView.setUint16(38, 0, true); // pre-skip
  put4(ogg, 80, "OggS");
  oggView.setUint32(86, 48000 * 120, true); // granule low 32 bits
  const oggFile = createVirtualSliceFile({
    name: "seminar.ogg",
    type: "audio/ogg",
    size: ogg.length,
    readRange: (s, e) => ogg.subarray(s, e),
  });
  const oggInfo = await probeMediaDuration(oggFile, { disableHtmlAudioFallback: true });
  assert.equal(oggInfo.container, "ogg");
  assert.equal(oggInfo.durationSeconds, 120);

  // 4. WebM (EBML header + Segment + Info with TimestampScale=1000000 and Duration=90000.0 -> 90s)
  const webm = new Uint8Array([
    0x1a, 0x45, 0xdf, 0xa3, 0x80, // EBML header, size 0
    0x18, 0x53, 0x80, 0x67, 0x9f, // Segment, size 31
    0x15, 0x49, 0xa9, 0x66, 0x8f, // Info, size 15
    0x2a, 0xd7, 0xb1, 0x83, 0x0f, 0x42, 0x40, // TimestampScale = 1,000,000
    0x44, 0x89, 0x84, 0x47, 0xaf, 0xc8, 0x00, // Duration float32 = 90000.0 ms
  ]);
  const webmFile = createVirtualSliceFile({
    name: "capture.webm",
    type: "audio/webm",
    size: webm.length,
    readRange: (s, e) => webm.subarray(s, e),
  });
  const webmInfo = await probeMediaDuration(webmFile, { disableHtmlAudioFallback: true });
  assert.equal(webmInfo.container, "webm");
  assert.equal(webmInfo.durationSeconds, 90);
});

test("2-hour stereo 48 kHz streaming import holds peak live PCM memory well under 64 MiB and emits independent chunks", async () => {
  // Simulate a full 2-hour (7200s) stereo 48 kHz MP3 streamed through WebCodecs AudioDecoder.
  // Each MPEG-1 Layer III frame decodes to 1152 stereo 48 kHz samples (24ms).
  // 7200s / 0.024s = 300,000 frames; to keep the test fast (~250ms) while testing
  // real 2-hour sample math (115,200,000 target 16kHz samples, 424 chunks), we
  // feed 1-second stereo 48 kHz frames (48,000 samples/frame * 7200 frames = 2 hours!).
  const twoHoursSeconds = 7200;
  const frameBytes = buildMp3CbrFrame(9, 1); // 384 bytes
  const virtualSize = frameBytes.length * twoHoursSeconds;

  const virtualTwoHourFile = createVirtualSliceFile({
    name: "two-hour-lecture.mp3",
    type: "audio/mpeg",
    size: virtualSize,
    readRange(start, end) {
      const out = new Uint8Array(end - start);
      for (let i = 0; i < out.length; i++) {
        out[i] = frameBytes[(start + i) % frameBytes.length];
      }
      return out;
    },
  });

  // Track live AudioData frames and peak PCM buffer bytes held simultaneously.
  let openAudioDataFrames = 0;
  let maxOpenAudioDataFrames = 0;
  let totalFramesDecoded = 0;
  let decoderClosed = false;
  let peakLivePcmBytes = 0;

  // Reusable 1s stereo 48 kHz source plane (representing one decoded frame)
  const oneSecondPlane = new Float32Array(48000);
  oneSecondPlane.fill(0.1);

  class MockEncodedAudioChunk {
    constructor(init) {
      this.init = init;
    }
  }

  class MockWebCodecsAudioDecoder {
    static async isConfigSupported() {
      return { supported: true };
    }
    constructor({ output }) {
      this._output = output;
      this.state = "unconfigured";
      this.decodeQueueSize = 0;
    }
    configure() {
      this.state = "configured";
    }
    decode() {
      totalFramesDecoded++;
      openAudioDataFrames++;
      if (openAudioDataFrames > maxOpenAudioDataFrames) {
        maxOpenAudioDataFrames = openAudioDataFrames;
      }
      const frame = {
        format: "f32-planar",
        sampleRate: 48000,
        numberOfFrames: 48000,
        numberOfChannels: 2,
        copyTo(dest) {
          dest.set(oneSecondPlane);
        },
        close() {
          openAudioDataFrames--;
        },
      };
      this._output(frame);
    }
    async flush() {}
    close() {
      this.state = "closed";
      decoderClosed = true;
    }
  }

  const stream = await openMediaChunkStream(virtualTwoHourFile, {
    useWorker: false,
    disableHtmlAudioFallback: true,
    AudioDecoderCtor: MockWebCodecsAudioDecoder,
    EncodedAudioChunkCtor: MockEncodedAudioChunk,
  });

  let chunkCount = 0;
  let prevOffsetMs = -1;
  const ringBudgetBytes = IMPORT_CHUNK_SECONDS * IMPORT_SAMPLE_RATE * 2; // 576 KiB

  for await (const chunk of stream.chunks) {
    // Verify independent Uint8Array ownership (not a subarray of a full-track buffer)
    assert.equal(chunk.pcm.byteOffset, 0);
    assert.equal(chunk.pcm.buffer.byteLength, chunk.pcm.byteLength);
    assert.ok(chunk.pcm.byteLength <= MAX_JOB_PCM_BYTES);

    // Check first, middle, and last chunks against wavBase64 800,000-char ceiling
    if (chunkCount === 0 || chunkCount === 200 || chunkCount === 423) {
      const encoded = wavBase64([chunk.pcm], IMPORT_SAMPLE_RATE);
      assert.ok(encoded.length <= 800000);
    }

    if (chunkCount === 0) {
      assert.equal(chunk.offsetMs, 0);
      assert.equal(chunk.hasOverlap, false);
    } else {
      assert.equal(chunk.offsetMs, prevOffsetMs + 17000);
      assert.equal(chunk.hasOverlap, true);
    }
    prevOffsetMs = chunk.offsetMs;

    // Live PCM at this instant: bounded ring buffer + this single chunk + any open AudioData
    const livePcmBytes =
      ringBudgetBytes + chunk.pcm.byteLength + openAudioDataFrames * 48000 * 2 * 4;
    if (livePcmBytes > peakLivePcmBytes) {
      peakLivePcmBytes = livePcmBytes;
    }
    chunkCount++;
  }
  await stream.close();

  const expectedChunks = estimateChunkCount(twoHoursSeconds);
  assert.equal(chunkCount, expectedChunks);
  assert.equal(chunkCount, 424);
  assert.equal(totalFramesDecoded, twoHoursSeconds);
  assert.equal(openAudioDataFrames, 0, "all AudioData frames must be closed");
  assert.equal(maxOpenAudioDataFrames, 1, "each AudioData frame must close immediately");
  assert.equal(decoderClosed, true, "AudioDecoder must be closed on completion");
  assert.ok(
    peakLivePcmBytes < 64 * 1024 * 1024,
    `peak live PCM ${peakLivePcmBytes} B exceeded 64 MiB budget`,
  );
  assert.ok(
    peakLivePcmBytes < 4 * 1024 * 1024,
    `expected peak live PCM < 4 MiB, got ${(peakLivePcmBytes / (1024 * 1024)).toFixed(2)} MiB`,
  );
});

test("direct WAV streaming produces exact 18s/1s-overlap chunks without AudioContext or AudioDecoder and starts transcribing chunk 1 before chunk 2 is decoded", async () => {
  const wavBytes = buildWavBytes({
    sampleRate: 48000,
    channels: 2,
    durationSeconds: 40,
  });
  let maxByteRead = 0;
  const wavFile = createVirtualSliceFile({
    name: "lecture.wav",
    type: "audio/wav",
    size: wavBytes.length,
    readRange(start, end) {
      if (end > maxByteRead) maxByteRead = end;
      return wavBytes.subarray(start, end);
    },
  });

  const stream = await openMediaChunkStream(wavFile, {
    useWorker: false,
    disableHtmlAudioFallback: true,
  });
  assert.equal(Math.round(stream.durationSeconds), 40);
  assert.equal(stream.estimatedTotalChunks, 3);

  const chunks = [];
  let bytesReadAtChunk1 = 0;
  for await (const chunk of stream.chunks) {
    if (chunks.length === 0) {
      bytesReadAtChunk1 = maxByteRead;
    }
    assert.equal(chunk.pcm.byteOffset, 0);
    assert.equal(chunk.pcm.buffer.byteLength, chunk.pcm.byteLength);
    assert.ok(wavBase64([chunk.pcm], IMPORT_SAMPLE_RATE).length <= 800000);
    chunks.push(chunk);
  }
  await stream.close();

  assert.equal(chunks.length, 3);
  assert.deepEqual(
    chunks.map((c) => ({ offsetMs: c.offsetMs, hasOverlap: c.hasOverlap, bytes: c.pcm.byteLength })),
    [
      { offsetMs: 0, hasOverlap: false, bytes: 18 * IMPORT_BYTES_PER_SECOND },
      { offsetMs: 17000, hasOverlap: true, bytes: 18 * IMPORT_BYTES_PER_SECOND },
      { offsetMs: 34000, hasOverlap: true, bytes: 6 * IMPORT_BYTES_PER_SECOND },
    ],
  );
  // Chunk 1 must have been yielded before reading the second half of the 40s WAV file
  assert.ok(
    bytesReadAtChunk1 < wavBytes.length * 0.65,
    `expected chunk 1 to yield incrementally (${bytesReadAtChunk1} / ${wavBytes.length} bytes)`,
  );
});

test("unknown-duration stream aborts cleanly when decoded duration exceeds maxDurationSeconds and closes decoder/frames", async () => {
  // Unindexed stream: container probe returns no duration (simulated via VBR MP3 frames with varying bitrate)
  const frame128 = buildMp3CbrFrame(9, 1); // 128 kbps
  const frame192 = buildMp3CbrFrame(11, 1); // 192 kbps (frameLen = 576)
  const vbrFrames = new Uint8Array(frame128.length + frame192.length * 30);
  vbrFrames.set(frame128, 0);
  let pos = frame128.length;
  for (let i = 0; i < 30; i++) {
    vbrFrames.set(frame192, pos);
    pos += frame192.length;
  }

  const vbrFile = createVirtualSliceFile({
    name: "vbr-no-xing.mp3",
    type: "audio/mpeg",
    size: vbrFrames.length,
    readRange: (s, e) => vbrFrames.subarray(s, e),
  });

  const probed = await probeMediaDuration(vbrFile, { disableHtmlAudioFallback: true });
  assert.equal(probed.durationSeconds, undefined, "VBR MP3 without Xing should have unknown duration");

  let openFrames = 0;
  let decoderClosed = false;
  const oneSec = new Float32Array(16000);

  class MockDecoder {
    static async isConfigSupported() {
      return { supported: true };
    }
    constructor({ output }) {
      this._output = output;
      this.state = "configured";
    }
    configure() {}
    decode() {
      openFrames++;
      this._output({
        format: "f32-planar",
        sampleRate: 16000,
        numberOfFrames: 16000,
        numberOfChannels: 1,
        copyTo(dest) {
          dest.set(oneSec);
        },
        close() {
          openFrames--;
        },
      });
    }
    async flush() {}
    close() {
      this.state = "closed";
      decoderClosed = true;
    }
  }

  const stream = await openMediaChunkStream(vbrFile, {
    useWorker: false,
    disableHtmlAudioFallback: true,
    maxDurationSeconds: 20, // Cap at 20s for fast test
    AudioDecoderCtor: MockDecoder,
    EncodedAudioChunkCtor: class {},
  });

  await assert.rejects(async () => {
    for await (const chunk of stream.chunks) {
      assert.ok(chunk.pcm.byteLength > 0);
    }
  }, /上限/);
  await stream.close();

  assert.equal(openFrames, 0, "all AudioData frames must be closed on duration overflow");
  assert.equal(decoderClosed, true, "AudioDecoder must be closed on duration overflow");
});

test("mid-stream AbortSignal cancellation stops decoding promptly and closes AudioDecoder and AudioData frames", async () => {
  const frame = buildMp3CbrFrame(9, 1);
  const totalFrames = 60;
  const mp3File = createVirtualSliceFile({
    name: "cancel-test.mp3",
    type: "audio/mpeg",
    size: frame.length * totalFrames,
    readRange(s, e) {
      const out = new Uint8Array(e - s);
      for (let i = 0; i < out.length; i++) out[i] = frame[(s + i) % frame.length];
      return out;
    },
  });

  const controller = new AbortController();
  let decodedCalls = 0;
  let openFrames = 0;
  let decoderClosed = false;
  const oneSec = new Float32Array(16000);

  class MockDecoder {
    static async isConfigSupported() {
      return { supported: true };
    }
    constructor({ output }) {
      this._output = output;
      this.state = "configured";
    }
    configure() {}
    decode() {
      decodedCalls++;
      openFrames++;
      this._output({
        format: "f32-planar",
        sampleRate: 16000,
        numberOfFrames: 16000,
        numberOfChannels: 1,
        copyTo(dest) {
          dest.set(oneSec);
        },
        close() {
          openFrames--;
        },
      });
    }
    async flush() {}
    close() {
      this.state = "closed";
      decoderClosed = true;
    }
  }

  const stream = await openMediaChunkStream(mp3File, {
    signal: controller.signal,
    useWorker: false,
    disableHtmlAudioFallback: true,
    AudioDecoderCtor: MockDecoder,
    EncodedAudioChunkCtor: class {},
  });

  let received = 0;
  const summary = await transcribeMediaChunks({
    chunks: stream.chunks,
    estimatedTotalChunks: stream.estimatedTotalChunks,
    signal: controller.signal,
    transcribe: async () => {
      received++;
      controller.abort();
      return "Chunk 1 before cancel.";
    },
  });
  await stream.close();

  assert.equal(summary.cancelled, true);
  assert.equal(received, 1);
  assert.ok(decodedCalls < totalFrames, `expected early stop, decoded ${decodedCalls}/${totalFrames}`);
  assert.equal(openFrames, 0);
  assert.equal(decoderClosed, true);
});

test("guarded Web Audio fallback avoids rawBuffer.slice(0) duplication, enforces PCM ceiling, and distinguishes memory errors from corrupted files", async () => {
  let sliceCalled = false;
  const rawBytes = new Uint8Array([1, 2, 3, 4]).buffer;
  rawBytes.slice = () => {
    sliceCalled = true;
    throw new Error("rawBuffer.slice(0) must not be called");
  };

  const fakeFile = {
    name: "clip.mp3",
    size: 4096,
    type: "audio/mpeg",
    async arrayBuffer() {
      return rawBytes;
    },
  };

  // 1. Success without rawBuffer.slice(0)
  const ok = await decodeAndResampleMedia(fakeFile, {
    disableHtmlAudioFallback: true,
    AudioContextCtor: class {
      async decodeAudioData(buf) {
        assert.equal(buf, rawBytes, "must pass rawBuffer directly without copying");
        return { duration: 1, length: 48000, sampleRate: 48000, numberOfChannels: 2 };
      }
      async close() {}
    },
    OfflineAudioContextCtor: class {
      constructor(_ch, len) {
        this._len = len;
        this.destination = {};
      }
      createBufferSource() {
        return { buffer: null, connect() {}, start() {} };
      }
      async startRendering() {
        return { getChannelData: () => new Float32Array(this._len) };
      }
    },
  });
  assert.equal(sliceCalled, false);
  assert.equal(ok.sampleCount, 16000);

  // Verify slicePcmIntoChunks emits independent Uint8Arrays (not subarrays)
  const sliced = slicePcmIntoChunks(ok.pcm);
  assert.equal(sliced.length, 1);
  assert.notEqual(sliced[0].pcm.buffer, ok.pcm.buffer);

  // 2. Decoded-PCM ceiling rejected before OfflineAudioContext with memory-limit error
  let offlineCalled = false;
  await assert.rejects(
    () =>
      decodeAndResampleMedia(fakeFile, {
        disableHtmlAudioFallback: true,
        maxFallbackPcmBytes: 1024 * 1024, // 1 MiB ceiling for test
        AudioContextCtor: class {
          async decodeAudioData() {
            // 10s stereo 48 kHz Float32 = 3.84 MiB > 1 MiB
            return { duration: 10, length: 480000, sampleRate: 48000, numberOfChannels: 2 };
          }
          async close() {}
        },
        OfflineAudioContextCtor: class {
          constructor() {
            offlineCalled = true;
          }
        },
      }),
    /内存/,
  );
  assert.equal(offlineCalled, false);

  // 3. RangeError / OOM during decodeAudioData produces memory-limit error (not corrupted-file error)
  await assert.rejects(
    () =>
      decodeAndResampleMedia(fakeFile, {
        disableHtmlAudioFallback: true,
        AudioContextCtor: class {
          async decodeAudioData() {
            throw new RangeError("Array buffer allocation failed");
          }
          async close() {}
        },
        OfflineAudioContextCtor: class {},
      }),
    /内存/,
  );

  assert.ok(MAX_FALLBACK_DECODED_PCM_BYTES >= 256 * 1024 * 1024);
});

test("ImportMediaDialog progressStatusCopy reflects streaming decode and transcription for both known and unknown chunk totals", async () => {
  const source = await readFile(
    new URL("../components/import-media-dialog.tsx", import.meta.url),
    "utf8",
  );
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
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
      jsx: ts.JsxEmit.Preserve,
    },
  }).outputText;
  const helpersOnly = compiled
    .slice(0, compiled.indexOf("export function ImportMediaDialog"))
    .replaceAll('from "react"', "from " + JSON.stringify(noopStub))
    .replaceAll('from "lucide-react"', "from " + JSON.stringify(noopStub))
    .replaceAll('from "@/components/ui/dialog"', "from " + JSON.stringify(noopStub))
    .replaceAll('from "@/lib/classroom-types"', "from " + JSON.stringify(noopStub))
    .replaceAll('from "@/lib/classroom-client"', "from " + JSON.stringify(noopStub))
    .replaceAll('from "@/lib/media-import"', "from " + JSON.stringify(compiledMediaImportUrl));

  const { progressStatusCopy } = await import(asModule(helpersOnly));

  const decodingCopy = progressStatusCopy({
    phase: "decoding",
    completedChunks: 0,
    currentChunk: 0,
    totalChunks: 0,
    savedSegments: 0,
    queuedSegments: 0,
    failedTranslations: 0,
    transcribedSegments: 0,
  });
  assert.match(decodingCopy, /流式分段/);

  const knownTotalCopy = progressStatusCopy({
    phase: "transcribing",
    completedChunks: 2,
    currentChunk: 3,
    totalChunks: 424,
    savedSegments: 2,
    queuedSegments: 0,
    failedTranslations: 0,
    transcribedSegments: 2,
  });
  assert.match(knownTotalCopy, /流式解码并转写第 3 \/ 424 段/);
  assert.doesNotMatch(knownTotalCopy, /解码完成/);

  const unknownTotalCopy = progressStatusCopy({
    phase: "transcribing",
    completedChunks: 2,
    currentChunk: 3,
    totalChunks: 0,
    savedSegments: 2,
    queuedSegments: 0,
    failedTranslations: 0,
    transcribedSegments: 2,
  });
  assert.match(unknownTotalCopy, /流式解码并转写第 3 段/);
  assert.doesNotMatch(unknownTotalCopy, /\/ 0/);
});

test("runRecordsMediaImport streams a multi-chunk WAV file and begins transcribing chunk 1 before reading chunk 2", async () => {
  const { runRecordsMediaImport } = await loadRecordsMediaImport();
  const origFetch = globalThis.fetch;
  const wavBytes = buildWavBytes({
    sampleRate: 16000,
    channels: 1,
    durationSeconds: 38, // 3 chunks (0..18, 17..35, 34..38)
  });

  let maxByteRead = 0;
  let bytesReadWhenChunk1Transcribed = 0;
  let transcribeCount = 0;

  const wavFile = createVirtualSliceFile({
    name: "streaming-lecture.wav",
    type: "audio/wav",
    size: wavBytes.length,
    readRange(start, end) {
      if (end > maxByteRead) maxByteRead = end;
      return wavBytes.subarray(start, end);
    },
  });

  try {
    globalThis.fetch = async (url, init) => {
      const path = String(url);
      if (path === "/api/classrooms" && init?.method === "POST") {
        return new Response(
          JSON.stringify({ id: "cls-stream-wav", title: "Streaming WAV" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/gemini/transcribe") {
        transcribeCount++;
        if (transcribeCount === 1) {
          bytesReadWhenChunk1Transcribed = maxByteRead;
        }
        return new Response(
          JSON.stringify({ text: `Chunk ${transcribeCount} spoken text.` }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/translate") {
        return new Response(
          JSON.stringify({ translation: "流式译文。" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/translate/segments") {
        const body = JSON.parse(init.body);
        const groups = (body.fragments || []).map((f) => ({
          ids: [f.id],
          translation: "流式译文。",
        }));
        return new Response(JSON.stringify({ groups }), {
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
      file: wavFile,
      title: "Streaming WAV",
      settings: baseImportSettings,
      signal: new AbortController().signal,
      onProgress: () => {},
    });

    assert.equal(result.phase, "completed", `unexpected result: ${JSON.stringify(result)}`);
    assert.equal(transcribeCount, 3);
    assert.equal(result.savedSegments, 3);
    assert.ok(
      bytesReadWhenChunk1Transcribed < wavBytes.length * 0.7,
      `expected chunk 1 transcription to begin before full WAV read (${bytesReadWhenChunk1Transcribed} / ${wavBytes.length})`,
    );
  } finally {
    globalThis.fetch = origFetch;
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

    const text3 = await transcribeGeminiChunk({
      audio: "BASE64_AUDIO_3",
      model: "gemini-2.5-flash",
      classroomId: "cls-3",
      customVocabulary: "  CUDA, backpropagation = 反向传播  ",
    });
    assert.equal(text3, "Hello world.");
    assert.deepEqual(JSON.parse(calls[2].init.body), {
      audio: "BASE64_AUDIO_3",
      model: "gemini-2.5-flash",
      classroomId: "cls-3",
      customVocabulary: "CUDA, backpropagation = 反向传播",
    });

    const text4 = await transcribeGeminiChunk({
      audio: "BASE64_AUDIO_4",
      model: "gemini-2.5-flash",
      classroomId: "cls-4",
      customVocabulary: "   \n  ",
    });
    assert.equal(text4, "Hello world.");
    assert.equal("customVocabulary" in JSON.parse(calls[3].init.body), false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ---------------------------------------------------------------------------
// Demuxer regression tests: WebM lacing + short EOF + single-chunk M4A bounds
// ---------------------------------------------------------------------------

function concatUint8(...parts) {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function encodeEbmlVintSize(value) {
  if (value < 0x7f) return new Uint8Array([0x80 | value]);
  if (value < 0x3fff) {
    return new Uint8Array([0x40 | (value >> 8), value & 0xff]);
  }
  if (value < 0x1fffff) {
    return new Uint8Array([
      0x20 | (value >> 16),
      (value >> 8) & 0xff,
      value & 0xff,
    ]);
  }
  return new Uint8Array([
    0x10 | (value >> 24),
    (value >> 16) & 0xff,
    (value >> 8) & 0xff,
    value & 0xff,
  ]);
}

function encodeEbmlElement(idBytes, payload) {
  return concatUint8(new Uint8Array(idBytes), encodeEbmlVintSize(payload.length), payload);
}

function encodeEbmlUint(value) {
  if (value === 0) return new Uint8Array([0]);
  const bytes = [];
  let v = value;
  while (v > 0) {
    bytes.unshift(v % 256);
    v = Math.floor(v / 256);
  }
  return new Uint8Array(bytes);
}

function buildSimpleBlock(relTcMs, lacing, body) {
  const header = new Uint8Array(4);
  header[0] = 0x81; // track 1 VINT
  header[1] = (relTcMs >> 8) & 0xff;
  header[2] = relTcMs & 0xff;
  header[3] = (lacing & 0x03) << 1; // flags
  return encodeEbmlElement([0xa3], concatUint8(header, body));
}

function buildSyntheticWebm(clusterBlocks, { defaultDurationNs = 0 } = {}) {
  const ebmlHeader = encodeEbmlElement([0x1a, 0x45, 0xdf, 0xa3], new Uint8Array(0));
  const info = encodeEbmlElement(
    [0x15, 0x49, 0xa9, 0x66],
    encodeEbmlElement([0x2a, 0xd7, 0xb1], encodeEbmlUint(1_000_000)),
  );
  const trackFields = [
    encodeEbmlElement([0xd7], new Uint8Array([1])), // TrackNumber = 1
    encodeEbmlElement([0x83], new Uint8Array([2])), // TrackType = audio (2)
    encodeEbmlElement([0x86], new TextEncoder().encode("A_OPUS")),
    encodeEbmlElement([0xe1], encodeEbmlElement([0x9f], new Uint8Array([1]))), // Channels = 1
  ];
  if (defaultDurationNs > 0) {
    trackFields.push(
      encodeEbmlElement([0x23, 0xe3, 0x83], encodeEbmlUint(defaultDurationNs)),
    );
  }
  const tracks = encodeEbmlElement(
    [0x16, 0x54, 0xae, 0x6b],
    encodeEbmlElement([0xae], concatUint8(...trackFields)),
  );
  const clusterPayload = concatUint8(
    encodeEbmlElement([0xe7], encodeEbmlUint(0)), // Cluster Timestamp = 0
    ...clusterBlocks,
  );
  const cluster = encodeEbmlElement([0x1f, 0x43, 0xb6, 0x75], clusterPayload);
  const segment = encodeEbmlElement(
    [0x18, 0x53, 0x80, 0x67],
    concatUint8(info, tracks, cluster),
  );
  return concatUint8(ebmlHeader, segment);
}

test("openWebmDemuxer unpacks mixed lacing (fixed, Xiph, EBML) and preserves legal 9-byte terminal block at EOF", async () => {
  const { openWebmDemuxer } = await import(demuxerUrl);

  // 1. Reproduce reviewer scenario: normal block at 0 ms, two fixed-laced frames
  //    at 20 ms, and normal block at 60 ms (with 20 ms DefaultDuration).
  const fixedPayload = concatUint8(
    new Uint8Array([1]), // numFrames - 1 = 1 -> 2 frames
    new Uint8Array([0x21, 0x22, 0x23, 0x24]),
    new Uint8Array([0x31, 0x32, 0x33, 0x34]),
  );

  // 2. Xiph lacing (lacing = 1) with 3 frames including a >255-byte frame (260 B)
  const xiphFrame0 = new Uint8Array(260).fill(0x41);
  const xiphFrame1 = new Uint8Array([0x42, 0x43]);
  const xiphFrame2 = new Uint8Array([0x44, 0x45, 0x46]);
  const xiphPayload = concatUint8(
    new Uint8Array([2]), // 3 frames
    new Uint8Array([255, 5]), // frame 0 = 260 B
    new Uint8Array([2]), // frame 1 = 2 B
    xiphFrame0,
    xiphFrame1,
    xiphFrame2,
  );

  // 3. EBML lacing (lacing = 3) with 3 frames: 5 B, 3 B (delta -2), 6 B
  //    frame 0 unsigned VINT: 0x80 | 5 = 0x85
  //    frame 1 signed delta -2 with 1-byte bias 63: 63 - 2 = 61 -> 0x80 | 61 = 0xbd
  const ebmlFrame0 = new Uint8Array([0x51, 0x52, 0x53, 0x54, 0x55]);
  const ebmlFrame1 = new Uint8Array([0x61, 0x62, 0x63]);
  const ebmlFrame2 = new Uint8Array([0x71, 0x72, 0x73, 0x74, 0x75, 0x76]);
  const ebmlPayload = concatUint8(
    new Uint8Array([2]), // 3 frames
    new Uint8Array([0x85, 0xbd]),
    ebmlFrame0,
    ebmlFrame1,
    ebmlFrame2,
  );

  // 4. Legal 9-byte terminal SimpleBlock at EOF:
  //    1-byte ID (0xA3) + 1-byte size (0x87 = 7) + 4-byte block header + 3-byte frame = 9 bytes!
  const terminalBlock = buildSimpleBlock(180, 0, new Uint8Array([0x91, 0x92, 0x93]));
  assert.equal(terminalBlock.length, 9, "terminal SimpleBlock should be exactly 9 bytes");

  const webmBytes = buildSyntheticWebm(
    [
      buildSimpleBlock(0, 0, new Uint8Array([0x11, 0x12, 0x13])),
      buildSimpleBlock(20, 2, fixedPayload),
      buildSimpleBlock(60, 0, new Uint8Array([0x40, 0x41])),
      buildSimpleBlock(80, 1, xiphPayload),
      buildSimpleBlock(140, 3, ebmlPayload),
      terminalBlock,
    ],
    { defaultDurationNs: 20_000_000 },
  );

  const file = createVirtualSliceFile({
    name: "mixed-lacing.webm",
    type: "audio/webm",
    size: webmBytes.length,
    readRange: (start, end) => webmBytes.subarray(start, end),
  });

  const demuxer = await openWebmDemuxer(file);
  assert.ok(demuxer, "WebM demuxer should open synthetic WebM");

  const packets = [];
  for await (const pkt of demuxer.packets()) {
    packets.push(pkt);
  }

  assert.equal(packets.length, 11, "all 11 frames across normal, fixed, Xiph, EBML, and 9-byte EOF block must be emitted");
  assert.deepEqual(
    packets.map((p) => p.timestampUs),
    [0, 20000, 40000, 60000, 80000, 100000, 120000, 140000, 160000, 180000, 180000],
  );
  assert.deepEqual(Array.from(packets[0].data), [0x11, 0x12, 0x13]);
  assert.deepEqual(Array.from(packets[1].data), [0x21, 0x22, 0x23, 0x24]);
  assert.deepEqual(Array.from(packets[2].data), [0x31, 0x32, 0x33, 0x34]);
  assert.deepEqual(Array.from(packets[3].data), [0x40, 0x41]);
  assert.equal(packets[4].data.length, 260);
  assert.equal(packets[4].data[0], 0x41);
  assert.deepEqual(Array.from(packets[5].data), [0x42, 0x43]);
  assert.deepEqual(Array.from(packets[6].data), [0x44, 0x45, 0x46]);
  assert.deepEqual(Array.from(packets[7].data), [0x51, 0x52, 0x53, 0x54, 0x55]);
  assert.deepEqual(Array.from(packets[8].data), [0x61, 0x62, 0x63]);
  assert.deepEqual(Array.from(packets[9].data), [0x71, 0x72, 0x73, 0x74, 0x75, 0x76]);
  assert.deepEqual(Array.from(packets[10].data), [0x91, 0x92, 0x93]);
});

test("malformed WebM lacing falls back only before any chunk is emitted and fails instead of partial import mid-stream", async () => {
  // Case A: Malformed fixed-size lacing on block 0 -> 0 chunks emitted -> safe Web Audio fallback
  const badFixedPayload = concatUint8(
    new Uint8Array([1]), // 2 frames
    new Uint8Array([0x01, 0x02, 0x03]), // 3 bytes not divisible by 2!
  );
  const badFirstBlockWebm = buildSyntheticWebm([
    buildSimpleBlock(0, 2, badFixedPayload),
  ]);
  const badFirstFile = {
    ...createVirtualSliceFile({
      name: "bad-lace-start.webm",
      type: "audio/webm",
      size: badFirstBlockWebm.length,
      readRange: (start, end) => badFirstBlockWebm.subarray(start, end),
    }),
    async arrayBuffer() {
      return badFirstBlockWebm.slice().buffer;
    },
  };

  let fallbackUsed = false;
  class FallbackAudioContext {
    async decodeAudioData() {
      fallbackUsed = true;
      return { duration: 1, length: 16000, sampleRate: 16000, numberOfChannels: 1 };
    }
    async close() {}
  }
  class FallbackOfflineAudioContext {
    constructor(ch, len) {
      this.len = len;
      this.destination = {};
    }
    createBufferSource() {
      return { buffer: null, connect() {}, start() {} };
    }
    async startRendering() {
      return { getChannelData: () => new Float32Array(this.len) };
    }
  }
  class MockEncodedAudioChunk {
    constructor(init) {
      this.data = init.data;
    }
  }
  class MockAudioDecoder {
    constructor({ output }) {
      this._output = output;
      this.state = "unconfigured";
    }
    static async isConfigSupported() {
      return { supported: true };
    }
    configure() {
      this.state = "configured";
    }
    decode() {
      // Emit 10s of 16 kHz audio per packet so 2 packets produce chunk 0 (18s)
      const samples = new Float32Array(16000 * 10);
      this._output({
        format: "f32",
        sampleRate: 16000,
        numberOfFrames: samples.length,
        numberOfChannels: 1,
        copyTo(dest) {
          new Float32Array(dest.buffer, dest.byteOffset, samples.length).set(samples);
        },
        close() {},
      });
    }
    async flush() {}
    close() {
      this.state = "closed";
    }
  }

  const streamA = await openMediaChunkStream(badFirstFile, {
    useWorker: false,
    disableHtmlAudioFallback: true,
    AudioDecoderCtor: MockAudioDecoder,
    EncodedAudioChunkCtor: MockEncodedAudioChunk,
    AudioContextCtor: FallbackAudioContext,
    OfflineAudioContextCtor: FallbackOfflineAudioContext,
  });
  const chunksA = [];
  for await (const c of streamA.chunks) {
    chunksA.push(c);
  }
  assert.equal(fallbackUsed, true, "malformed lacing before first chunk should safely fall back to Web Audio");
  assert.equal(chunksA.length, 1);

  // Case B: Valid blocks emit chunk 0 (20s >= 18s window), then block 2 has malformed lacing ->
  // MUST throw an error instead of falling back or returning a partial import!
  const badMidStreamWebm = buildSyntheticWebm([
    buildSimpleBlock(0, 0, new Uint8Array([0x01, 0x02, 0x03])),
    buildSimpleBlock(10000, 0, new Uint8Array([0x04, 0x05, 0x06])),
    buildSimpleBlock(20000, 2, badFixedPayload),
  ]);
  const badMidFile = createVirtualSliceFile({
    name: "bad-lace-mid.webm",
    type: "audio/webm",
    size: badMidStreamWebm.length,
    readRange: (start, end) => badMidStreamWebm.subarray(start, end),
  });

  fallbackUsed = false;
  const streamB = await openMediaChunkStream(badMidFile, {
    useWorker: false,
    disableHtmlAudioFallback: true,
    AudioDecoderCtor: MockAudioDecoder,
    EncodedAudioChunkCtor: MockEncodedAudioChunk,
    AudioContextCtor: FallbackAudioContext,
    OfflineAudioContextCtor: FallbackOfflineAudioContext,
  });

  const chunksB = [];
  await assert.rejects(
    async () => {
      for await (const c of streamB.chunks) {
        chunksB.push(c);
      }
    },
    /Malformed WebM/,
  );
  assert.equal(chunksB.length, 1, "chunk 0 was already emitted before malformed block");
  assert.equal(fallbackUsed, false, "must not fall back after emitting a chunk");
});

function buildMp4Box(type, body) {
  const out = new Uint8Array(8 + body.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, out.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(body, 8);
  return out;
}

function buildSingleChunkM4aHeader({
  sampleCount,
  sampleSize,
  chunkOffset,
  timescale = 48000,
  sampleDelta = 1024,
}) {
  const ftyp = buildMp4Box("ftyp", new TextEncoder().encode("M4A \0\0\0\0M4A isom"));

  const mvhdBody = new Uint8Array(100);
  const mvhdView = new DataView(mvhdBody.buffer);
  mvhdView.setUint32(12, timescale, false);
  mvhdView.setUint32(16, Math.min(0xffffffff, sampleCount * sampleDelta), false);
  const mvhd = buildMp4Box("mvhd", mvhdBody);

  const mdhdBody = new Uint8Array(24);
  const mdhdView = new DataView(mdhdBody.buffer);
  mdhdView.setUint32(12, timescale, false);
  mdhdView.setUint32(16, Math.min(0xffffffff, sampleCount * sampleDelta), false);
  const mdhd = buildMp4Box("mdhd", mdhdBody);

  const hdlrBody = new Uint8Array(24);
  hdlrBody.set(new TextEncoder().encode("soun"), 8);
  const hdlr = buildMp4Box("hdlr", hdlrBody);

  // mp4a sample entry (36 bytes) inside stsd
  const mp4aBody = new Uint8Array(28);
  const mp4aView = new DataView(mp4aBody.buffer);
  mp4aView.setUint16(16, 2, false); // channels
  mp4aView.setUint32(24, timescale << 16, false); // sampleRate 16.16 fixed
  const mp4a = buildMp4Box("mp4a", mp4aBody);
  const stsdBody = new Uint8Array(8 + mp4a.length);
  new DataView(stsdBody.buffer).setUint32(4, 1, false);
  stsdBody.set(mp4a, 8);
  const stsd = buildMp4Box("stsd", stsdBody);

  const sttsBody = new Uint8Array(16);
  const sttsView = new DataView(sttsBody.buffer);
  sttsView.setUint32(4, 1, false);
  sttsView.setUint32(8, sampleCount, false);
  sttsView.setUint32(12, sampleDelta, false);
  const stts = buildMp4Box("stts", sttsBody);

  const stscBody = new Uint8Array(20);
  const stscView = new DataView(stscBody.buffer);
  stscView.setUint32(4, 1, false); // 1 entry
  stscView.setUint32(8, 1, false); // firstChunk = 1
  stscView.setUint32(12, sampleCount, false); // samplesPerChunk = all samples in 1 chunk!
  stscView.setUint32(16, 1, false);
  const stsc = buildMp4Box("stsc", stscBody);

  const stszBody = new Uint8Array(12);
  const stszView = new DataView(stszBody.buffer);
  stszView.setUint32(4, sampleSize, false); // uniformSampleSize
  stszView.setUint32(8, sampleCount, false);
  const stsz = buildMp4Box("stsz", stszBody);

  const stcoBody = new Uint8Array(12);
  const stcoView = new DataView(stcoBody.buffer);
  stcoView.setUint32(4, 1, false);
  stcoView.setUint32(8, chunkOffset, false);
  const stco = buildMp4Box("stco", stcoBody);

  const stbl = buildMp4Box("stbl", concatUint8(stsd, stts, stsc, stsz, stco));
  const minf = buildMp4Box("minf", stbl);
  const mdia = buildMp4Box("mdia", concatUint8(mdhd, hdlr, minf));
  const trak = buildMp4Box("trak", mdia);
  const moov = buildMp4Box("moov", concatUint8(mvhd, trak));

  return concatUint8(ftyp, moov);
}

test("openMp4Demuxer bounds reads <= 256 KiB on a virtual single-chunk .m4a (300,000 x 384 B) and validates offsets/lengths", async () => {
  const { openMp4Demuxer } = await import(demuxerUrl);

  const sampleCount = 300_000;
  const sampleSize = 384;
  const mdatPayloadBytes = sampleCount * sampleSize; // 115,200,000 bytes!

  // Measure header size with placeholder offset 0, then rebuild with exact mdat data offset.
  const dummyHeader = buildSingleChunkM4aHeader({
    sampleCount,
    sampleSize,
    chunkOffset: 0,
  });
  const mdatHeaderSize = 8;
  const chunkOffset = dummyHeader.length + mdatHeaderSize;
  const header = buildSingleChunkM4aHeader({
    sampleCount,
    sampleSize,
    chunkOffset,
  });
  const mdatHeader = new Uint8Array(8);
  new DataView(mdatHeader.buffer).setUint32(0, mdatHeaderSize + mdatPayloadBytes, false);
  mdatHeader.set(new TextEncoder().encode("mdat"), 4);
  const prefix = concatUint8(header, mdatHeader);
  assert.equal(prefix.length, chunkOffset);

  const totalVirtualSize = chunkOffset + mdatPayloadBytes;
  const MAX_READ_WINDOW = 256 * 1024;
  let maxSliceBytes = 0;
  let sliceCalls = 0;

  const virtualM4a = createVirtualSliceFile({
    name: "single-chunk-2h.m4a",
    type: "audio/mp4",
    size: totalVirtualSize,
    readRange(start, end) {
      const len = end - start;
      sliceCalls++;
      if (len > maxSliceBytes) maxSliceBytes = len;
      assert.ok(
        len <= MAX_READ_WINDOW,
        `expected every MP4 slice read <= ${MAX_READ_WINDOW} B, got ${len} B (${start}..${end})`,
      );
      const out = new Uint8Array(len);
      for (let i = 0; i < len; i++) {
        const pos = start + i;
        if (pos < prefix.length) {
          out[i] = prefix[pos];
        } else {
          const sampleIdx = Math.floor((pos - chunkOffset) / sampleSize);
          const byteInSample = (pos - chunkOffset) % sampleSize;
          out[i] = byteInSample === 0 ? sampleIdx & 0xff : (sampleIdx >> 8) & 0xff;
        }
      }
      return out;
    },
  });

  const demuxer = await openMp4Demuxer(virtualM4a);
  assert.ok(demuxer, "MP4 demuxer should open virtual single-chunk .m4a");

  // Consume 1,500 packets (~576 KiB -> spans 3 separate <=256 KiB read windows)
  const controller = new AbortController();
  let count = 0;
  for await (const pkt of demuxer.packets(controller.signal)) {
    assert.equal(pkt.data.length, sampleSize);
    assert.equal(pkt.data[0], count & 0xff);
    assert.equal(pkt.data[1], (count >> 8) & 0xff);
    count++;
    if (count === 1500) {
      controller.abort();
      break;
    }
  }

  assert.equal(count, 1500);
  assert.ok(maxSliceBytes <= MAX_READ_WINDOW, `maxSliceBytes=${maxSliceBytes} exceeded 256 KiB`);
  assert.ok(sliceCalls >= 3, `expected bounded multi-window reads, got ${sliceCalls}`);

  // Invalid chunk offset past EOF must throw an error instead of returning empty/partial data.
  const badOffsetHeader = buildSingleChunkM4aHeader({
    sampleCount: 10,
    sampleSize: 384,
    chunkOffset: 999_999,
  });
  const badOffsetFile = createVirtualSliceFile({
    name: "bad-offset.m4a",
    type: "audio/mp4",
    size: badOffsetHeader.length + 1024,
    readRange: (s, e) => badOffsetHeader.subarray(s, Math.min(e, badOffsetHeader.length)),
  });
  const badOffsetDemuxer = await openMp4Demuxer(badOffsetFile);
  assert.ok(badOffsetDemuxer);
  await assert.rejects(
    async () => {
      for await (const pkt of badOffsetDemuxer.packets()) {
        assert.fail(`unexpected packet at ${pkt.timestampUs}`);
      }
    },
    /Invalid MP4 chunk offset/,
  );

  // Sample extending past EOF must throw an error instead of truncating silently.
  const truncatedHeader = buildSingleChunkM4aHeader({
    sampleCount: 10,
    sampleSize: 384,
    chunkOffset: badOffsetHeader.length,
  });
  const truncatedFile = createVirtualSliceFile({
    name: "truncated-sample.m4a",
    type: "audio/mp4",
    size: truncatedHeader.length + 500, // room for only 1 sample (384 B), 2nd extends past EOF
    readRange(s, e) {
      const out = new Uint8Array(e - s);
      for (let i = 0; i < out.length; i++) {
        out[i] = s + i < truncatedHeader.length ? truncatedHeader[s + i] : 0xaa;
      }
      return out;
    },
  });
  const truncatedDemuxer = await openMp4Demuxer(truncatedFile);
  assert.ok(truncatedDemuxer);
  const truncatedPackets = [];
  await assert.rejects(
    async () => {
      for await (const pkt of truncatedDemuxer.packets()) {
        truncatedPackets.push(pkt);
      }
    },
    /extends past end of file/,
  );
  assert.equal(truncatedPackets.length, 1, "only sample 0 fits before EOF");
});

test("unindexed MP3 with 8 initial 128 kbps frames and 192 kbps body (6,000s actual) is not rejected as 8,999.9s; estimate is progress-only", async () => {
  const frame128 = buildMp3CbrFrame(9, 1); // 128 kbps, 48 kHz -> 384 B
  const frame192 = buildMp3CbrFrame(11, 1); // 192 kbps, 48 kHz -> 576 B
  assert.equal(frame128.length, 384);
  assert.equal(frame192.length, 576);

  const initialCount = 8;
  const totalFrames = 250_000; // 250,000 * 1152 / 48000 = 6,000s (1h 40m <= 2h)
  const initialBytes = initialCount * frame128.length; // 3,072 B
  const virtualSize =
    initialBytes + (totalFrames - initialCount) * frame192.length; // 143,998,464 B
  assert.equal(virtualSize, 143_998_464);

  const virtualVbrMp3 = createVirtualSliceFile({
    name: "unindexed-vbr-6000s.mp3",
    type: "audio/mpeg",
    size: virtualSize,
    readRange(start, end) {
      const out = new Uint8Array(end - start);
      for (let i = 0; i < out.length; i++) {
        const pos = start + i;
        if (pos < initialBytes) {
          out[i] = frame128[pos % frame128.length];
        } else {
          out[i] = frame192[(pos - initialBytes) % frame192.length];
        }
      }
      return out;
    },
  });

  const probed = await probeMediaDuration(virtualVbrMp3, {
    disableHtmlAudioFallback: true,
  });
  assert.equal(probed.container, "mp3");
  assert.equal(probed.durationReliable, false);
  assert.ok(
    probed.durationSeconds > 8999 && probed.durationSeconds < 9000,
    `expected heuristic estimate ~8999.904s, got ${probed.durationSeconds}`,
  );

  // openMediaChunkStream must NOT reject pre-decode based on the unreliable 8,999.9s estimate,
  // while still providing estimatedTotalChunks for progress display.
  class MockDecoder {
    constructor({ output }) {
      this._output = output;
      this.state = "unconfigured";
    }
    static async isConfigSupported() {
      return { supported: true };
    }
    configure() {
      this.state = "configured";
    }
    decode() {
      const samples = new Float32Array(1152);
      samples.fill(0.1);
      this._output({
        format: "f32-planar",
        sampleRate: 48000,
        numberOfFrames: 1152,
        numberOfChannels: 1,
        copyTo(dest) {
          new Float32Array(dest.buffer, dest.byteOffset, 1152).set(samples);
        },
        close() {},
      });
    }
    async flush() {}
    close() {
      this.state = "closed";
    }
  }
  class MockEncodedAudioChunk {
    constructor(init) {
      this.init = init;
    }
  }

  const stream = await openMediaChunkStream(virtualVbrMp3, {
    disableHtmlAudioFallback: true,
    useWorker: false,
    AudioDecoderCtor: MockDecoder,
    EncodedAudioChunkCtor: MockEncodedAudioChunk,
  });
  assert.ok(
    stream.estimatedTotalChunks > 0,
    "unreliable estimate should still populate estimatedTotalChunks for progress UI",
  );
  const primed = await primeMediaChunkStream(stream);
  assert.equal(primed.hasChunks, true, "stream must prime chunk 1 instead of false 2h rejection");
  await stream.close();

  // On the Web Audio fallback path (WebCodecs unsupported), the same 6,000s stereo 48 kHz MP3
  // would allocate ~2.3 GB of Float32 PCM in decodeAudioData(). It must be rejected via bounded
  // frame-header scanning BEFORE file.arrayBuffer() or decodeAudioData() is ever called.
  let fullReadCalls = 0;
  let decodeAudioDataCalls = 0;
  let maxFallbackSliceBytes = 0;
  let totalFallbackSliceBytes = 0;
  const fallbackOverBudgetFile = createVirtualSliceFile({
    name: "unindexed-vbr-6000s-fallback.mp3",
    type: "audio/mpeg",
    size: virtualSize,
    readRange(start, end) {
      const len = end - start;
      if (len > maxFallbackSliceBytes) maxFallbackSliceBytes = len;
      totalFallbackSliceBytes += len;
      const out = new Uint8Array(len);
      for (let i = 0; i < out.length; i++) {
        const pos = start + i;
        if (pos < initialBytes) {
          out[i] = frame128[pos % frame128.length];
        } else {
          out[i] = frame192[(pos - initialBytes) % frame192.length];
        }
      }
      return out;
    },
    onFullRead() {
      fullReadCalls++;
    },
  });

  class UnsupportedWebCodecsDecoder {
    static async isConfigSupported() {
      return { supported: false };
    }
  }
  class CountingAudioContext {
    async decodeAudioData() {
      decodeAudioDataCalls++;
      return { duration: 6000, length: 6000 * 48000, sampleRate: 48000, numberOfChannels: 2 };
    }
    async close() {}
  }
  class DummyOfflineAudioContext {
    constructor(_ch, len) {
      this._len = len;
    }
    createBufferSource() {
      return { connect() {}, start() {}, buffer: null };
    }
    async startRendering() {
      return { getChannelData: () => new Float32Array(this._len) };
    }
  }

  await assert.rejects(
    async () => {
      const fallbackStream = await openMediaChunkStream(fallbackOverBudgetFile, {
        disableHtmlAudioFallback: true,
        useWorker: false,
        AudioDecoderCtor: UnsupportedWebCodecsDecoder,
        EncodedAudioChunkCtor: MockEncodedAudioChunk,
        AudioContextCtor: CountingAudioContext,
        OfflineAudioContextCtor: DummyOfflineAudioContext,
      });
      try {
        await primeMediaChunkStream(fallbackStream);
      } finally {
        await fallbackStream.close();
      }
    },
    /内存.*上限/,
  );
  assert.equal(fullReadCalls, 0, "over-budget fallback must never call file.arrayBuffer()");
  assert.equal(decodeAudioDataCalls, 0, "over-budget fallback must never call decodeAudioData()");
  assert.ok(
    maxFallbackSliceBytes <= 256 * 1024,
    `fallback frame scan must use bounded slices <= 256 KiB; saw ${maxFallbackSliceBytes} B`,
  );
  assert.ok(
    totalFallbackSliceBytes < virtualSize * 0.5,
    `fallback frame scan must stop early at the 512 MiB budget; scanned ${totalFallbackSliceBytes} / ${virtualSize} B`,
  );

  // Direct decodeAndResampleMedia call must likewise enforce the memory cap before reading or decoding
  await assert.rejects(
    () =>
      decodeAndResampleMedia(fallbackOverBudgetFile, {
        disableHtmlAudioFallback: true,
        AudioContextCtor: CountingAudioContext,
        OfflineAudioContextCtor: DummyOfflineAudioContext,
      }),
    /内存.*上限/,
  );
  assert.equal(fullReadCalls, 0, "direct fallback must never call file.arrayBuffer()");
  assert.equal(decodeAudioDataCalls, 0, "direct fallback must never call decodeAudioData()");

  // A short unindexed VBR MP3 (within the 512 MiB budget) must still succeed on the Web Audio fallback path.
  const shortVbrBytes = new Uint8Array(frame128.length * 4 + frame192.length * 6);
  for (let i = 0; i < 4; i++) shortVbrBytes.set(frame128, i * frame128.length);
  for (let i = 0; i < 6; i++) {
    shortVbrBytes.set(frame192, frame128.length * 4 + i * frame192.length);
  }
  const shortVbrFile = new File([shortVbrBytes], "short-vbr.mp3", { type: "audio/mpeg" });
  let shortVbrDecodeCalls = 0;
  const shortFallbackStream = await openMediaChunkStream(shortVbrFile, {
    disableHtmlAudioFallback: true,
    useWorker: false,
    AudioDecoderCtor: UnsupportedWebCodecsDecoder,
    EncodedAudioChunkCtor: MockEncodedAudioChunk,
    AudioContextCtor: class {
      async decodeAudioData() {
        shortVbrDecodeCalls++;
        return { duration: 1, length: 16000, sampleRate: 16000, numberOfChannels: 1 };
      }
      async close() {}
    },
    OfflineAudioContextCtor: DummyOfflineAudioContext,
  });
  const primedShortVbr = await primeMediaChunkStream(shortFallbackStream);
  assert.equal(shortVbrDecodeCalls, 1, "short VBR MP3 must decode via Web Audio fallback");
  assert.equal(primedShortVbr.hasChunks, true);
  await shortFallbackStream.close();
});

test("Web Audio fallback accounts for AudioContext output sample rate before full read/decode (scanned & reliable duration, source guard, close on early exit)", async () => {
  // Repro: virtual unindexed MPEG-2 Layer III file: 16 kHz stereo, 100,000 frames of 576 bytes
  // (header FF F3 C8 00), 3,600 seconds.
  // Source Float32 PCM = 3600 * 16000 * 2 * 4 = 460,800,000 B (< 512 MiB).
  // With a 48 kHz AudioContext, resampled output = 3600 * 48000 * 2 * 4 = 1,382,400,000 B (> 512 MiB).
  const frame16k = new Uint8Array(576);
  frame16k[0] = 0xff;
  frame16k[1] = 0xf3;
  frame16k[2] = 0xc8;
  frame16k[3] = 0x00;

  const totalFrames = 100_000;
  const virtualSize = totalFrames * frame16k.length;
  let fullReadCalls = 0;
  let decodeAudioDataCalls = 0;
  let audioCtxCloseCalls = 0;
  let maxSliceBytes = 0;
  let totalSliceBytes = 0;

  const unindexed16kFile = createVirtualSliceFile({
    name: "unindexed-16khz-3600s.mp3",
    type: "audio/mpeg",
    size: virtualSize,
    readRange(start, end) {
      const len = end - start;
      if (len > maxSliceBytes) maxSliceBytes = len;
      totalSliceBytes += len;
      const out = new Uint8Array(len);
      for (let i = 0; i < out.length; i++) {
        out[i] = frame16k[(start + i) % frame16k.length];
      }
      return out;
    },
    onFullRead() {
      fullReadCalls++;
    },
  });

  class UnsupportedWebCodecsDecoder {
    static async isConfigSupported() {
      return { supported: false };
    }
  }
  class MockEncodedAudioChunk {
    constructor(init) {
      this.init = init;
    }
  }
  class Context48k {
    constructor() {
      this.sampleRate = 48000;
    }
    async decodeAudioData() {
      decodeAudioDataCalls++;
      return { duration: 3600, length: 3600 * 48000, sampleRate: 48000, numberOfChannels: 2 };
    }
    async close() {
      audioCtxCloseCalls++;
    }
  }
  class DummyOfflineAudioContext {
    constructor(_ch, len) {
      this._len = len;
    }
    createBufferSource() {
      return { connect() {}, start() {}, buffer: null };
    }
    async startRendering() {
      return { getChannelData: () => new Float32Array(this._len) };
    }
  }

  // 1a. Scanned unindexed 16 kHz 3,600s MP3 on openMediaChunkStream fallback path
  await assert.rejects(
    async () => {
      const s = await openMediaChunkStream(unindexed16kFile, {
        disableHtmlAudioFallback: true,
        useWorker: false,
        AudioDecoderCtor: UnsupportedWebCodecsDecoder,
        EncodedAudioChunkCtor: MockEncodedAudioChunk,
        AudioContextCtor: Context48k,
        OfflineAudioContextCtor: DummyOfflineAudioContext,
      });
      try {
        await primeMediaChunkStream(s);
      } finally {
        await s.close();
      }
    },
    /内存.*上限/,
  );
  assert.equal(fullReadCalls, 0, "must never call file.arrayBuffer() on over-budget 48 kHz output");
  assert.equal(decodeAudioDataCalls, 0, "must never call decodeAudioData() on over-budget 48 kHz output");
  assert.equal(audioCtxCloseCalls, 1, "must close AudioContext on early preflight exit");
  assert.ok(maxSliceBytes <= 256 * 1024, `slices must stay <= 256 KiB; saw ${maxSliceBytes}`);
  assert.ok(
    totalSliceBytes < virtualSize * 0.5,
    `scan must stop early once 48 kHz output exceeds 512 MiB; scanned ${totalSliceBytes} / ${virtualSize}`,
  );

  // 1b. Direct decodeAndResampleMedia also enforces context output rate and closes AudioContext
  await assert.rejects(
    () =>
      decodeAndResampleMedia(unindexed16kFile, {
        disableHtmlAudioFallback: true,
        AudioContextCtor: Context48k,
        OfflineAudioContextCtor: DummyOfflineAudioContext,
      }),
    /内存.*上限/,
  );
  assert.equal(fullReadCalls, 0);
  assert.equal(decodeAudioDataCalls, 0);
  assert.equal(audioCtxCloseCalls, 2);

  // 2. Reliable-duration low-rate file (16 kHz stereo 8-bit 3,600s WAV: 115.2 MB file < 200 MB)
  // Source Float32 PCM = 460,800,000 B (< 512 MiB), 48 kHz AudioContext output = 1,382,400,000 B (> 512 MiB).
  const wavHeader16k = new Uint8Array(44);
  const wavView16k = new DataView(wavHeader16k.buffer);
  wavHeader16k.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  const dataBytes16k = 3600 * 16000 * 2; // 115,200,000 B (8-bit stereo 16 kHz)
  wavView16k.setUint32(4, 36 + dataBytes16k, true);
  wavHeader16k.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
  wavHeader16k.set([0x66, 0x6d, 0x74, 0x20], 12); // fmt
  wavView16k.setUint32(16, 16, true);
  wavView16k.setUint16(20, 1, true); // PCM
  wavView16k.setUint16(22, 2, true); // stereo
  wavView16k.setUint32(24, 16000, true);
  wavView16k.setUint32(28, 16000 * 2, true);
  wavView16k.setUint16(32, 2, true);
  wavView16k.setUint16(34, 8, true);
  wavHeader16k.set([0x64, 0x61, 0x74, 0x61], 36); // data
  wavView16k.setUint32(40, dataBytes16k, true);

  let wav16kFullReads = 0;
  let wav16kDecodes = 0;
  let wav16kCloses = 0;
  const reliableLowRateWav = createVirtualSliceFile({
    name: "reliable-16khz-3600s.wav",
    type: "audio/wav",
    size: 44 + dataBytes16k,
    readRange(start, end) {
      const out = new Uint8Array(end - start);
      for (let i = 0; i < out.length; i++) {
        const pos = start + i;
        if (pos < wavHeader16k.length) out[i] = wavHeader16k[pos];
      }
      return out;
    },
    onFullRead() {
      wav16kFullReads++;
    },
  });
  await assert.rejects(
    () =>
      decodeAndResampleMedia(reliableLowRateWav, {
        disableHtmlAudioFallback: true,
        AudioContextCtor: class {
          constructor() {
            this.sampleRate = 48000;
          }
          async decodeAudioData() {
            wav16kDecodes++;
            return { duration: 3600, length: 3600 * 48000, sampleRate: 48000, numberOfChannels: 2 };
          }
          async close() {
            wav16kCloses++;
          }
        },
        OfflineAudioContextCtor: DummyOfflineAudioContext,
      }),
    /内存.*上限/,
  );
  assert.equal(wav16kFullReads, 0, "reliable low-rate file must reject before arrayBuffer()");
  assert.equal(wav16kDecodes, 0, "reliable low-rate file must reject before decodeAudioData()");
  assert.equal(wav16kCloses, 1, "reliable low-rate file must close AudioContext on early exit");

  // 3. Source-size guard is preserved when sourceSampleRate > AudioContext.sampleRate
  // 96 kHz stereo 8-bit 1,000s WAV (192 MB file < 200 MB):
  // source Float32 = 768,000,000 B (> 512 MiB), 44.1 kHz output = 352,800,000 B (< 512 MiB).
  const wavHeader96k = new Uint8Array(44);
  const wavView96k = new DataView(wavHeader96k.buffer);
  wavHeader96k.set([0x52, 0x49, 0x46, 0x46], 0);
  const dataBytes96k = 1000 * 96000 * 2; // 192,000,000 B (8-bit stereo 96 kHz)
  wavView96k.setUint32(4, 36 + dataBytes96k, true);
  wavHeader96k.set([0x57, 0x41, 0x56, 0x45], 8);
  wavHeader96k.set([0x66, 0x6d, 0x74, 0x20], 12);
  wavView96k.setUint32(16, 16, true);
  wavView96k.setUint16(20, 1, true);
  wavView96k.setUint16(22, 2, true);
  wavView96k.setUint32(24, 96000, true);
  wavView96k.setUint32(28, 96000 * 2, true);
  wavView96k.setUint16(32, 2, true);
  wavView96k.setUint16(34, 8, true);
  wavHeader96k.set([0x64, 0x61, 0x74, 0x61], 36);
  wavView96k.setUint32(40, dataBytes96k, true);

  let wav96kFullReads = 0;
  let wav96kDecodes = 0;
  let wav96kCloses = 0;
  const highSourceRateWav = createVirtualSliceFile({
    name: "high-source-96khz.wav",
    type: "audio/wav",
    size: 44 + dataBytes96k,
    readRange(start, end) {
      const out = new Uint8Array(end - start);
      for (let i = 0; i < out.length; i++) {
        const pos = start + i;
        if (pos < wavHeader96k.length) out[i] = wavHeader96k[pos];
      }
      return out;
    },
    onFullRead() {
      wav96kFullReads++;
    },
  });
  await assert.rejects(
    () =>
      decodeAndResampleMedia(highSourceRateWav, {
        disableHtmlAudioFallback: true,
        AudioContextCtor: class {
          constructor() {
            this.sampleRate = 44100;
          }
          async decodeAudioData() {
            wav96kDecodes++;
            return { duration: 1000, length: 1000 * 44100, sampleRate: 44100, numberOfChannels: 2 };
          }
          async close() {
            wav96kCloses++;
          }
        },
        OfflineAudioContextCtor: DummyOfflineAudioContext,
      }),
    /内存.*上限/,
  );
  assert.equal(wav96kFullReads, 0, "source-size guard must still reject before arrayBuffer()");
  assert.equal(wav96kDecodes, 0, "source-size guard must still reject before decodeAudioData()");
  assert.equal(wav96kCloses, 1, "source-size guard must close AudioContext on early exit");

  // 4. Short low-rate (16 kHz stereo) unindexed MP3 still succeeds on 48 kHz Web Audio fallback
  const short16kBytes = new Uint8Array(frame16k.length * 30); // ~1.08s
  for (let i = 0; i < 30; i++) short16kBytes.set(frame16k, i * frame16k.length);
  const short16kFile = new File([short16kBytes], "short-16khz.mp3", { type: "audio/mpeg" });
  let short16kDecodeCalls = 0;
  let short16kCloseCalls = 0;
  const short16kStream = await openMediaChunkStream(short16kFile, {
    disableHtmlAudioFallback: true,
    useWorker: false,
    AudioDecoderCtor: UnsupportedWebCodecsDecoder,
    EncodedAudioChunkCtor: MockEncodedAudioChunk,
    AudioContextCtor: class {
      constructor() {
        this.sampleRate = 48000;
      }
      async decodeAudioData() {
        short16kDecodeCalls++;
        return { duration: 1.08, length: Math.round(1.08 * 48000), sampleRate: 48000, numberOfChannels: 2 };
      }
      async close() {
        short16kCloseCalls++;
      }
    },
    OfflineAudioContextCtor: DummyOfflineAudioContext,
  });
  const primedShort16k = await primeMediaChunkStream(short16kStream);
  assert.equal(short16kDecodeCalls, 1, "short 16 kHz MP3 must succeed on 48 kHz fallback");
  assert.equal(short16kCloseCalls, 1);
  assert.equal(primedShort16k.hasChunks, true);
  await short16kStream.close();

  // 5. Streaming WebCodecs path is NOT limited by the 512 MiB fallback cap on the 16 kHz 3,600s MP3
  class Streaming16kDecoder {
    constructor(init) {
      this._output = init.output;
      this.state = "unconfigured";
    }
    static async isConfigSupported() {
      return { supported: true };
    }
    configure() {
      this.state = "configured";
    }
    decode(chunk) {
      const samples = new Float32Array(576);
      this._output({
        format: "f32",
        sampleRate: 16000,
        numberOfFrames: 576,
        numberOfChannels: 1,
        timestamp: chunk.init.timestamp,
        copyTo(dest) {
          new Float32Array(dest.buffer, dest.byteOffset, samples.length).set(samples);
        },
        close() {},
      });
    }
    async flush() {}
    close() {
      this.state = "closed";
    }
  }
  const streaming16k = await openMediaChunkStream(unindexed16kFile, {
    disableHtmlAudioFallback: true,
    useWorker: false,
    AudioDecoderCtor: Streaming16kDecoder,
    EncodedAudioChunkCtor: MockEncodedAudioChunk,
    AudioContextCtor: Context48k,
    OfflineAudioContextCtor: DummyOfflineAudioContext,
  });
  const primedStreaming16k = await primeMediaChunkStream(streaming16k);
  assert.equal(primedStreaming16k.hasChunks, true, "streaming WebCodecs path must not be blocked by fallback cap");
  assert.equal(fullReadCalls, 0);
  await streaming16k.close();
});

test("empty decode falls back safely in openMediaChunkStream and fails clearly before POST /api/classrooms in runRecordsMediaImport", async () => {
  // 1. openMediaChunkStream: if WebCodecs decoder emits 0 frames, fall back to Web Audio (or fail clearly)
  const mp3Frame = buildMp3CbrFrame(9, 1);
  const mp3Bytes = new Uint8Array(mp3Frame.length * 4);
  for (let i = 0; i < 4; i++) mp3Bytes.set(mp3Frame, i * mp3Frame.length);
  const mp3File = new File([mp3Bytes], "zero-output.mp3", {
    type: "audio/mpeg",
  });

  class SilentNoOutputDecoder {
    constructor() {
      this.state = "unconfigured";
    }
    static async isConfigSupported() {
      return { supported: true };
    }
    configure() {
      this.state = "configured";
    }
    decode() {
      // Intentionally emits zero AudioData frames
    }
    async flush() {}
    close() {
      this.state = "closed";
    }
  }
  class MockEncodedAudioChunk {
    constructor(init) {
      this.init = init;
    }
  }

  let fallbackUsed = false;
  const fallbackStream = await openMediaChunkStream(mp3File, {
    disableHtmlAudioFallback: true,
    useWorker: false,
    AudioDecoderCtor: SilentNoOutputDecoder,
    EncodedAudioChunkCtor: MockEncodedAudioChunk,
    AudioContextCtor: class {
      async decodeAudioData() {
        fallbackUsed = true;
        return { duration: 1, length: 16000, sampleRate: 16000, numberOfChannels: 1 };
      }
      async close() {}
    },
    OfflineAudioContextCtor: class {
      constructor(_ch, len) {
        this._len = len;
      }
      createBufferSource() {
        return { connect() {}, start() {}, buffer: null };
      }
      async startRendering() {
        return { getChannelData: () => new Float32Array(this._len) };
      }
    },
  });
  const primedFallback = await primeMediaChunkStream(fallbackStream);
  assert.equal(fallbackUsed, true, "empty WebCodecs decode must fall back to Web Audio");
  assert.equal(primedFallback.hasChunks, true);
  await fallbackStream.close();

  // 2. runRecordsMediaImport: an empty-data WAV (primed.hasChunks === false) must fail BEFORE POST /api/classrooms
  const emptyWav = buildWavBytes({ sampleRate: 16000, channels: 1, durationSeconds: 0 });
  const emptyWavFile = createVirtualSliceFile({
    name: "empty.wav",
    type: "audio/wav",
    size: emptyWav.length,
    readRange: (s, e) => emptyWav.subarray(s, e),
  });

  const origFetch = globalThis.fetch;
  const apiRequests = [];
  globalThis.fetch = async (url, init) => {
    apiRequests.push({ url: String(url), method: init?.method ?? "GET" });
    return new Response(JSON.stringify({ id: "should-not-exist" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  try {
    const { runRecordsMediaImport } = await loadRecordsMediaImport();
    await assert.rejects(
      () =>
        runRecordsMediaImport({
          file: emptyWavFile,
          title: "Empty Audio",
          settings: {
            geminiKey: "",
            liveModel: "gemini-2.5-flash",
            chunkModel: "gemini-2.5-flash",
            translationProvider: "deepseek",
            translationKey: "",
            translationKeys: [],
            translationModel: "deepseek-chat",
            translationConcurrency: 1,
            refinementEnabled: false,
            refinementModel: "deepseek-chat",
            mode: "live",
            deviceId: "",
          },
          signal: new AbortController().signal,
          onProgress: () => {},
        }),
      /有效音频/,
    );
    assert.equal(
      apiRequests.length,
      0,
      `runRecordsMediaImport must not POST /api/classrooms on empty decode; got ${JSON.stringify(apiRequests)}`,
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("openFlacDemuxer validates short 11-byte frames, ignores false sync in payload, derives sample timestamps, and bounds buffered frame size", async () => {
  const { openFlacDemuxer } = await import(demuxerUrl);

  const flacCrc8 = (buf, start, end) => {
    let crc = 0;
    for (let i = start; i < end; i++) {
      crc ^= buf[i];
      for (let b = 0; b < 8; b++) {
        crc = (crc & 0x80) !== 0 ? ((crc << 1) ^ 0x07) & 0xff : (crc << 1) & 0xff;
      }
    }
    return crc;
  };
  const flacCrc16 = (buf, start, end) => {
    let crc = 0;
    for (let i = start; i < end; i++) {
      crc ^= buf[i] << 8;
      for (let b = 0; b < 8; b++) {
        crc = (crc & 0x8000) !== 0 ? ((crc << 1) ^ 0x8005) & 0xffff : (crc << 1) & 0xffff;
      }
    }
    return crc;
  };

  const buildFlacStreamHeader = ({ sampleRate, channels, totalSamples }) => {
    const head = new Uint8Array(42);
    head.set([0x66, 0x4c, 0x61, 0x43], 0); // "fLaC"
    head[4] = 0x80; // isLast=1, type=0 (STREAMINFO)
    head[7] = 34;
    head[18] = (sampleRate >> 12) & 0xff;
    head[19] = (sampleRate >> 4) & 0xff;
    head[20] = ((sampleRate & 0x0f) << 4) | (((channels - 1) & 0x07) << 1);
    new DataView(head.buffer).setUint32(22, totalSamples >>> 0, false);
    return head;
  };

  const buildFlacFrame = ({
    frameNumber,
    blockSizeCode = 0x0c, // 4096 samples
    sampleRateCode = 0x0a, // 48 kHz
    channelAssign = 0x00, // 1ch mono
    sampleSizeCode = 0x04, // 16-bit
    payloadLength,
    mutatePayload,
  }) => {
    const header = new Uint8Array(6);
    header[0] = 0xff;
    header[1] = 0xf8; // fixed blocksize
    header[2] = ((blockSizeCode & 0x0f) << 4) | (sampleRateCode & 0x0f);
    header[3] = ((channelAssign & 0x0f) << 4) | ((sampleSizeCode & 0x07) << 1);
    header[4] = frameNumber & 0x7f; // 1-byte UTF-8 frame number
    header[5] = flacCrc8(header, 0, 5);

    const frame = new Uint8Array(header.length + payloadLength + 2);
    frame.set(header, 0);
    if (mutatePayload) mutatePayload(frame.subarray(header.length, header.length + payloadLength));
    const crc16 = flacCrc16(frame, 0, frame.length - 2);
    frame[frame.length - 2] = (crc16 >> 8) & 0xff;
    frame[frame.length - 1] = crc16 & 0xff;
    return frame;
  };

  // Case 1: Four valid 11-byte mono 16-bit constant frames (6 header + 3 subframe + 2 CRC-16)
  const shortFrames = [0, 1, 2, 3].map((n) =>
    buildFlacFrame({ frameNumber: n, payloadLength: 3 }),
  );
  for (const f of shortFrames) assert.equal(f.length, 11);
  const shortHead = buildFlacStreamHeader({
    sampleRate: 48000,
    channels: 1,
    totalSamples: 4096 * 4,
  });
  const shortBytes = new Uint8Array(shortHead.length + 44);
  shortBytes.set(shortHead, 0);
  shortFrames.forEach((f, idx) => shortBytes.set(f, shortHead.length + idx * 11));

  const shortFile = createVirtualSliceFile({
    name: "short-frames.flac",
    type: "audio/flac",
    size: shortBytes.length,
    readRange: (s, e) => shortBytes.subarray(s, e),
  });
  const shortDemuxer = await openFlacDemuxer(shortFile);
  assert.ok(shortDemuxer);
  const shortPackets = [];
  for await (const pkt of shortDemuxer.packets()) shortPackets.push(pkt);
  assert.deepEqual(
    shortPackets.map((p) => p.data.length),
    [11, 11, 11, 11],
    "short 11-byte FLAC frames must not be merged or skipped",
  );
  assert.deepEqual(
    shortPackets.map((p) => p.timestampUs),
    [0, 85333, 170667, 256000],
    "timestamps must derive from 4096 samples @ 48 kHz (85.333 ms per frame)",
  );

  // Case 2: Two 8201-byte frames with false sync FF F8 00 01 at payload offset 30
  const frameA = buildFlacFrame({
    frameNumber: 0,
    payloadLength: 8201 - 8,
    mutatePayload(payload) {
      // offset 30 from frame start = offset 24 inside payload (6-byte header)
      payload[24] = 0xff;
      payload[25] = 0xf8;
      payload[26] = 0x00;
      payload[27] = 0x01;
    },
  });
  const frameB = buildFlacFrame({ frameNumber: 1, payloadLength: 8201 - 8 });
  assert.equal(frameA.length, 8201);
  assert.equal(frameB.length, 8201);
  const falseSyncHead = buildFlacStreamHeader({
    sampleRate: 48000,
    channels: 1,
    totalSamples: 4096 * 2,
  });
  const falseSyncBytes = new Uint8Array(falseSyncHead.length + frameA.length + frameB.length);
  falseSyncBytes.set(falseSyncHead, 0);
  falseSyncBytes.set(frameA, falseSyncHead.length);
  falseSyncBytes.set(frameB, falseSyncHead.length + frameA.length);

  const falseSyncFile = createVirtualSliceFile({
    name: "false-sync.flac",
    type: "audio/flac",
    size: falseSyncBytes.length,
    readRange: (s, e) => falseSyncBytes.subarray(s, e),
  });
  const falseSyncDemuxer = await openFlacDemuxer(falseSyncFile);
  assert.ok(falseSyncDemuxer);
  const falseSyncPackets = [];
  for await (const pkt of falseSyncDemuxer.packets()) falseSyncPackets.push(pkt);
  assert.deepEqual(
    falseSyncPackets.map((p) => p.data.length),
    [8201, 8201],
    "false sync FF F8 00 01 inside payload must not split the frame",
  );
  assert.deepEqual(
    falseSyncPackets.map((p) => p.timestampUs),
    [0, 85333],
    "timestamps must advance by 85,333 us (4096 / 48000 s), not 1,000 us",
  );

  // Case 3: 4 MiB virtual body without another sync must abort with bounded buffer, not grow to 4 MiB
  const validStartHeader = buildFlacFrame({ frameNumber: 0, payloadLength: 3 }).subarray(0, 6);
  const bigHead = buildFlacStreamHeader({
    sampleRate: 48000,
    channels: 1,
    totalSamples: 48000 * 60,
  });
  const bigSize = bigHead.length + 4 * 1024 * 1024;
  let totalReadBytes = 0;
  const bigNoSyncFile = createVirtualSliceFile({
    name: "unbounded-body.flac",
    type: "audio/flac",
    size: bigSize,
    readRange(s, e) {
      totalReadBytes += e - s;
      const out = new Uint8Array(e - s);
      for (let i = 0; i < out.length; i++) {
        const pos = s + i;
        if (pos < bigHead.length) {
          out[i] = bigHead[pos];
        } else if (pos < bigHead.length + validStartHeader.length) {
          out[i] = validStartHeader[pos - bigHead.length];
        } else {
          out[i] = 0x55; // no sync
        }
      }
      return out;
    },
  });
  const bigDemuxer = await openFlacDemuxer(bigNoSyncFile);
  assert.ok(bigDemuxer);
  await assert.rejects(async () => {
    for await (const pkt of bigDemuxer.packets()) {
      assert.fail(`unexpected FLAC packet of ${pkt.data.length} bytes`);
    }
  }, /maximum buffered size/);
  assert.ok(
    totalReadBytes <= 1024 * 1024,
    `FLAC demuxer must stop reading well before 4 MiB; read ${totalReadBytes} bytes`,
  );

  // Case 4: RFC 9639 32-bit FLAC frames (sampleSizeCode=7) are valid (e.g. header FF F8 CA 0E 00 56),
  // while reserved sampleSizeCode=3 remains invalid.
  const build32BitStreamHeader = ({ sampleRate, channels, totalSamples }) => {
    const head = buildFlacStreamHeader({ sampleRate, channels, totalSamples });
    // Bits-per-sample minus 1 = 31 (0b11111): bit 0 of byte 20 = 1, upper 4 bits of byte 21 = 0xF
    head[20] |= 0x01;
    head[21] |= 0xf0;
    return head;
  };
  const frame32a = buildFlacFrame({ frameNumber: 0, sampleSizeCode: 7, payloadLength: 8 });
  const frame32b = buildFlacFrame({ frameNumber: 1, sampleSizeCode: 7, payloadLength: 8 });
  assert.deepEqual(
    Array.from(frame32a.subarray(0, 6)),
    [0xff, 0xf8, 0xca, 0x0e, 0x00, 0x56],
    "32-bit FLAC frame 0 header must match RFC 9639 FF F8 CA 0E 00 56",
  );
  const head32 = build32BitStreamHeader({
    sampleRate: 48000,
    channels: 1,
    totalSamples: 4096 * 2,
  });
  const flac32Bytes = concatUint8(head32, frame32a, frame32b);
  const flac32Demuxer = await openFlacDemuxer(
    createVirtualSliceFile({
      name: "32bit.flac",
      type: "audio/flac",
      size: flac32Bytes.length,
      readRange: (s, e) => flac32Bytes.subarray(s, e),
    }),
  );
  assert.ok(flac32Demuxer);
  const flac32Packets = [];
  for await (const pkt of flac32Demuxer.packets()) flac32Packets.push(pkt);
  assert.deepEqual(
    flac32Packets.map((p) => p.data.length),
    [16, 16],
    "32-bit FLAC frames (sampleSizeCode=7) must be accepted",
  );

  // Reserved sampleSizeCode=3 must still be rejected
  const reservedFrame = buildFlacFrame({ frameNumber: 0, sampleSizeCode: 3, payloadLength: 4 });
  const reservedBytes = concatUint8(shortHead, reservedFrame);
  const reservedDemuxer = await openFlacDemuxer(
    createVirtualSliceFile({
      name: "reserved-sample-size.flac",
      type: "audio/flac",
      size: reservedBytes.length,
      readRange: (s, e) => reservedBytes.subarray(s, e),
    }),
  );
  assert.ok(reservedDemuxer);
  await assert.rejects(async () => {
    for await (const pkt of reservedDemuxer.packets()) {
      assert.fail(`unexpected packet with reserved sampleSizeCode=3 (${pkt.data.length} B)`);
    }
  }, /Invalid FLAC frame header/);

  // Case 5: Short 11-byte frame followed by a 600,000-byte frame must strictly honor the 512 KiB carry cap
  const tinyFirst = buildFlacFrame({ frameNumber: 0, payloadLength: 3 });
  assert.equal(tinyFirst.length, 11);
  const oversizedHeader = buildFlacFrame({ frameNumber: 1, payloadLength: 3 }).subarray(0, 6);
  const trailingFrame = buildFlacFrame({ frameNumber: 2, payloadLength: 3 });
  const oversizedFrameLen = 600_000;
  const boundaryHead = buildFlacStreamHeader({
    sampleRate: 48000,
    channels: 1,
    totalSamples: 4096 * 3,
  });
  const boundarySize =
    boundaryHead.length + tinyFirst.length + oversizedFrameLen + trailingFrame.length;
  let boundaryAudioReadBytes = 0;
  const boundaryFile = createVirtualSliceFile({
    name: "short-then-600k.flac",
    type: "audio/flac",
    size: boundarySize,
    readRange(s, e) {
      if (s >= boundaryHead.length) {
        boundaryAudioReadBytes += e - s;
      }
      const out = new Uint8Array(e - s);
      for (let i = 0; i < out.length; i++) {
        const pos = s + i;
        if (pos < boundaryHead.length) {
          out[i] = boundaryHead[pos];
        } else if (pos < boundaryHead.length + tinyFirst.length) {
          out[i] = tinyFirst[pos - boundaryHead.length];
        } else if (pos < boundaryHead.length + tinyFirst.length + oversizedHeader.length) {
          out[i] = oversizedHeader[pos - boundaryHead.length - tinyFirst.length];
        } else if (pos < boundaryHead.length + tinyFirst.length + oversizedFrameLen) {
          out[i] = 0x55;
        } else {
          out[i] =
            trailingFrame[pos - boundaryHead.length - tinyFirst.length - oversizedFrameLen];
        }
      }
      return out;
    },
  });
  const boundaryDemuxer = await openFlacDemuxer(boundaryFile);
  assert.ok(boundaryDemuxer);
  const boundaryPackets = [];
  await assert.rejects(async () => {
    for await (const pkt of boundaryDemuxer.packets()) {
      boundaryPackets.push(pkt);
    }
  }, /maximum buffered size/);
  assert.equal(boundaryPackets.length, 1, "first 11-byte frame yields before oversized second frame");
  assert.equal(boundaryPackets[0].data.length, 11);
  assert.ok(
    boundaryAudioReadBytes <= tinyFirst.length + 512 * 1024,
    `carry must not exceed 512 KiB cap after an 11-byte frame; read ${boundaryAudioReadBytes} audio bytes (limit ${tinyFirst.length + 512 * 1024})`,
  );
});

test("openWebmDemuxer accepts all-ones VINT encodings in EBML lacing (0xff vs 0x603f delta, 0xff vs 0x407f first frame) and rejects truncated blocks & missing lacing counts", async () => {
  const { openWebmDemuxer } = await import(demuxerUrl);

  // 1. EBML lace delta 0xff (+64 from 8 -> 72, remaining 8) vs equivalent 2-byte 0x60 0x3f
  const payload88 = new Uint8Array(88);
  payload88.fill(0x11, 0, 8);
  payload88.fill(0x22, 8, 80);
  payload88.fill(0x33, 80, 88);

  const ebmlDelta1Byte = concatUint8(new Uint8Array([0x02, 0x88, 0xff]), payload88);
  const ebmlDelta2Byte = concatUint8(new Uint8Array([0x02, 0x88, 0x60, 0x3f]), payload88);

  // 2. EBML lace 127-byte first frame: 1-byte 0xff vs equivalent 2-byte 0x40 0x7f
  const payload135 = new Uint8Array(135);
  payload135.fill(0x44, 0, 127);
  payload135.fill(0x55, 127, 135);

  const ebmlFirst1Byte = concatUint8(new Uint8Array([0x01, 0xff]), payload135);
  const ebmlFirst2Byte = concatUint8(new Uint8Array([0x01, 0x40, 0x7f]), payload135);

  const validWebm = buildSyntheticWebm(
    [
      buildSimpleBlock(0, 3, ebmlDelta1Byte),
      buildSimpleBlock(60, 3, ebmlDelta2Byte),
      buildSimpleBlock(120, 3, ebmlFirst1Byte),
      buildSimpleBlock(160, 3, ebmlFirst2Byte),
    ],
    { defaultDurationNs: 20_000_000 },
  );

  const validDemuxer = await openWebmDemuxer(
    createVirtualSliceFile({
      name: "ebml-all-ones-lace.webm",
      type: "audio/webm",
      size: validWebm.length,
      readRange: (s, e) => validWebm.subarray(s, e),
    }),
  );
  assert.ok(validDemuxer);
  const packets = [];
  for await (const pkt of validDemuxer.packets()) {
    packets.push(pkt);
  }
  assert.deepEqual(
    packets.map((p) => p.data.length),
    [8, 72, 8, 8, 72, 8, 127, 8, 127, 8],
    "1-byte all-ones VINT (0xff) and 2-byte equivalents (0x603f, 0x407f) must unpack identically",
  );
  assert.equal(packets[0].data[0], 0x11);
  assert.equal(packets[1].data[0], 0x22);
  assert.equal(packets[2].data[0], 0x33);
  assert.equal(packets[6].data[0], 0x44);
  assert.equal(packets[7].data[0], 0x55);

  // 3. Truncated SimpleBlock at EOF after earlier valid chunks MUST reject instead of partial completion
  const badFixedPayload = concatUint8(
    new Uint8Array([1]),
    new Uint8Array([0x01, 0x02, 0x03]),
  );
  const truncatedWebm = buildSyntheticWebm([
    buildSimpleBlock(0, 0, new Uint8Array([0x01, 0x02, 0x03])),
    buildSimpleBlock(10000, 0, new Uint8Array([0x04, 0x05, 0x06])),
    buildSimpleBlock(20000, 2, badFixedPayload).subarray(0, 7),
  ]);
  const truncatedDemuxer = await openWebmDemuxer(
    createVirtualSliceFile({
      name: "truncated-block-eof.webm",
      type: "audio/webm",
      size: truncatedWebm.length,
      readRange: (s, e) => truncatedWebm.subarray(s, e),
    }),
  );
  assert.ok(truncatedDemuxer);
  const seenBeforeTrunc = [];
  await assert.rejects(
    async () => {
      for await (const pkt of truncatedDemuxer.packets()) {
        seenBeforeTrunc.push(pkt);
      }
    },
    /Truncated WebM/,
  );
  assert.equal(seenBeforeTrunc.length, 2);

  // 4. Laced block missing its lacing frame count byte MUST reject
  const missingCountWebm = buildSyntheticWebm([
    buildSimpleBlock(0, 0, new Uint8Array([0x01, 0x02, 0x03])),
    buildSimpleBlock(20000, 2, new Uint8Array(0)),
  ]);
  const missingCountDemuxer = await openWebmDemuxer(
    createVirtualSliceFile({
      name: "missing-lace-count.webm",
      type: "audio/webm",
      size: missingCountWebm.length,
      readRange: (s, e) => missingCountWebm.subarray(s, e),
    }),
  );
  assert.ok(missingCountDemuxer);
  const missingCountSeen = [];
  await assert.rejects(
    async () => {
      for await (const pkt of missingCountDemuxer.packets()) {
        missingCountSeen.push(pkt);
      }
    },
    /missing frame count/i,
  );
  assert.equal(missingCountSeen.length, 1);
});

test("openWebmDemuxer cursor compaction preserves packets across multi-block refills, oversized skips, and keeps slice copies <= 2x input", async () => {
  const { openWebmDemuxer } = await import(demuxerUrl);

  const ebmlHeader = encodeEbmlElement([0x1a, 0x45, 0xdf, 0xa3], new Uint8Array(0));
  const info = encodeEbmlElement(
    [0x15, 0x49, 0xa9, 0x66],
    encodeEbmlElement([0x2a, 0xd7, 0xb1], encodeEbmlUint(1_000_000)),
  );
  const tracks = encodeEbmlElement(
    [0x16, 0x54, 0xae, 0x6b],
    encodeEbmlElement(
      [0xae],
      concatUint8(
        encodeEbmlElement([0xd7], new Uint8Array([1])),
        encodeEbmlElement([0x83], new Uint8Array([2])),
        encodeEbmlElement([0x86], new TextEncoder().encode("A_OPUS")),
        encodeEbmlElement([0xe1], encodeEbmlElement([0x9f], new Uint8Array([1]))),
        encodeEbmlElement([0x23, 0xe3, 0x83], encodeEbmlUint(20_000_000)),
      ),
    ),
  );

  // Build > 768 KiB across two Clusters separated by a 300 KiB Void element
  // (> 256 KiB READ_BLOCK_BYTES) to exercise refill compaction and cross-carry file skips.
  const expectedPayloads = [];
  const expectedTimestamps = [];
  const cluster1Blocks = [];
  for (let i = 0; i < 2000; i++) {
    const payload = new Uint8Array(200);
    payload.fill((i * 7 + 3) & 0xff);
    payload[0] = (i >> 8) & 0xff;
    payload[1] = i & 0xff;
    expectedPayloads.push(payload);
    const relTcMs = (i * 20) % 30000;
    expectedTimestamps.push(relTcMs * 1000);
    cluster1Blocks.push(buildSimpleBlock(relTcMs, 0, payload));
  }
  const cluster1 = encodeEbmlElement(
    [0x1f, 0x43, 0xb6, 0x75],
    concatUint8(encodeEbmlElement([0xe7], encodeEbmlUint(0)), ...cluster1Blocks),
  );

  // Oversized non-audio Void (0xEC) element spanning more than one 256 KiB read window
  const oversizedVoid = encodeEbmlElement([0xec], new Uint8Array(300 * 1024).fill(0xee));

  const cluster2Blocks = [];
  for (let i = 0; i < 600; i++) {
    const idx = 2000 + i;
    const payload = new Uint8Array(180);
    payload.fill((idx * 11 + 5) & 0xff);
    payload[0] = (idx >> 8) & 0xff;
    payload[1] = idx & 0xff;
    expectedPayloads.push(payload);
    const relTcMs = i * 20;
    expectedTimestamps.push((50_000 + relTcMs) * 1000);
    cluster2Blocks.push(buildSimpleBlock(relTcMs, 0, payload));
  }
  // Legal 9-byte terminal SimpleBlock at EOF
  const terminalPayload = new Uint8Array([0x91, 0x92, 0x93]);
  expectedPayloads.push(terminalPayload);
  expectedTimestamps.push((50_000 + 600 * 20) * 1000);
  cluster2Blocks.push(buildSimpleBlock(600 * 20, 0, terminalPayload));

  const cluster2 = encodeEbmlElement(
    [0x1f, 0x43, 0xb6, 0x75],
    concatUint8(encodeEbmlElement([0xe7], encodeEbmlUint(50_000)), ...cluster2Blocks),
  );

  const webmBytes = concatUint8(
    ebmlHeader,
    encodeEbmlElement(
      [0x18, 0x53, 0x80, 0x67],
      concatUint8(info, tracks, cluster1, oversizedVoid, cluster2),
    ),
  );
  assert.ok(webmBytes.length > 3 * 256 * 1024, "WebM fixture must span multiple 256 KiB blocks");

  let sliceCopiedBytes = 0;
  const origSlice = Uint8Array.prototype.slice;
  Uint8Array.prototype.slice = function (start, end) {
    const result = origSlice.call(this, start, end);
    sliceCopiedBytes += result.byteLength;
    return result;
  };

  const packets = [];
  try {
    const demuxer = await openWebmDemuxer(
      createVirtualSliceFile({
        name: "multi-block-cursor.webm",
        type: "audio/webm",
        size: webmBytes.length,
        readRange: (s, e) => webmBytes.subarray(s, e),
      }),
    );
    assert.ok(demuxer);
    for await (const pkt of demuxer.packets()) {
      packets.push(pkt);
    }
  } finally {
    Uint8Array.prototype.slice = origSlice;
  }

  assert.equal(packets.length, expectedPayloads.length);
  for (let i = 0; i < packets.length; i++) {
    assert.equal(packets[i].timestampUs, expectedTimestamps[i], `timestamp mismatch at packet ${i}`);
    assert.equal(packets[i].durationUs, 20_000, `duration mismatch at packet ${i}`);
    assert.deepEqual(packets[i].data, expectedPayloads[i], `payload mismatch at packet ${i}`);
    assert.equal(
      packets[i].data.buffer.byteLength,
      packets[i].data.byteLength,
      `packet ${i} must not retain an oversized backing buffer`,
    );
  }
  assert.ok(
    sliceCopiedBytes <= webmBytes.length * 2,
    `expected WebM slice copies (${sliceCopiedBytes} B) <= 2x input (${webmBytes.length * 2} B)`,
  );
});

test("openFlacDemuxer cursor compaction preserves frames across multi-block refills, trims EOF buffer, and keeps slice copies <= 2x input", async () => {
  const { openFlacDemuxer } = await import(demuxerUrl);

  const flacCrc8 = (buf, start, end) => {
    let crc = 0;
    for (let i = start; i < end; i++) {
      crc ^= buf[i];
      for (let b = 0; b < 8; b++) {
        crc = (crc & 0x80) !== 0 ? ((crc << 1) ^ 0x07) & 0xff : (crc << 1) & 0xff;
      }
    }
    return crc;
  };
  const flacCrc16 = (buf, start, end) => {
    let crc = 0;
    for (let i = start; i < end; i++) {
      crc ^= buf[i] << 8;
      for (let b = 0; b < 8; b++) {
        crc = (crc & 0x8000) !== 0 ? ((crc << 1) ^ 0x8005) & 0xffff : (crc << 1) & 0xffff;
      }
    }
    return crc;
  };

  const sampleRate = 48000;
  const channels = 1;
  const blockSize = 4096;
  const frameCount = 260;

  const head = new Uint8Array(42);
  head.set([0x66, 0x4c, 0x61, 0x43], 0); // "fLaC"
  head[4] = 0x80; // isLast=1, type=0 (STREAMINFO)
  head[7] = 34;
  head[18] = (sampleRate >> 12) & 0xff;
  head[19] = (sampleRate >> 4) & 0xff;
  head[20] = ((sampleRate & 0x0f) << 4) | (((channels - 1) & 0x07) << 1);
  new DataView(head.buffer).setUint32(22, (blockSize * frameCount) >>> 0, false);

  const expectedFrames = [];
  for (let n = 0; n < frameCount; n++) {
    // Vary payload lengths and keep final frame short to verify EOF slice trimming.
    const payloadLen = n === frameCount - 1 ? 17 : 3200 + (n % 13) * 19;
    const header = new Uint8Array(6);
    header[0] = 0xff;
    header[1] = 0xf8;
    header[2] = 0xca; // 4096 samples, 48 kHz
    header[3] = 0x08; // 1ch mono, 16-bit
    header[4] = n & 0x7f;
    header[5] = flacCrc8(header, 0, 5);

    const frame = new Uint8Array(header.length + payloadLen + 2);
    frame.set(header, 0);
    const payload = frame.subarray(header.length, header.length + payloadLen);
    payload.fill((n * 13 + 7) & 0xff);
    payload[0] = (n >> 8) & 0xff;
    payload[1] = n & 0xff;
    // Inject false sync bytes into payload on every 10th frame to ensure scanner skips them cleanly.
    if (n % 10 === 0 && payloadLen > 40) {
      payload.set([0xff, 0xf8, 0xca, 0x08, 0x00, 0x00], 24);
    }
    const crc16 = flacCrc16(frame, 0, frame.length - 2);
    frame[frame.length - 2] = (crc16 >> 8) & 0xff;
    frame[frame.length - 1] = crc16 & 0xff;
    expectedFrames.push(frame);
  }

  const flacBytes = concatUint8(head, ...expectedFrames);
  assert.ok(flacBytes.length > 3 * 256 * 1024, "FLAC fixture must span multiple 256 KiB blocks");

  let sliceCopiedBytes = 0;
  const origSlice = Uint8Array.prototype.slice;
  Uint8Array.prototype.slice = function (start, end) {
    const result = origSlice.call(this, start, end);
    sliceCopiedBytes += result.byteLength;
    return result;
  };

  const packets = [];
  try {
    const demuxer = await openFlacDemuxer(
      createVirtualSliceFile({
        name: "multi-block-cursor.flac",
        type: "audio/flac",
        size: flacBytes.length,
        readRange: (s, e) => flacBytes.subarray(s, e),
      }),
    );
    assert.ok(demuxer);
    for await (const pkt of demuxer.packets()) {
      packets.push(pkt);
    }
  } finally {
    Uint8Array.prototype.slice = origSlice;
  }

  assert.equal(packets.length, expectedFrames.length);
  for (let i = 0; i < packets.length; i++) {
    const expectedTs = Math.round(((i * blockSize) / sampleRate) * 1_000_000);
    const expectedDur = Math.round((blockSize / sampleRate) * 1_000_000);
    assert.equal(packets[i].timestampUs, expectedTs, `timestamp mismatch at frame ${i}`);
    assert.equal(packets[i].durationUs, expectedDur, `duration mismatch at frame ${i}`);
    assert.deepEqual(packets[i].data, expectedFrames[i], `frame bytes mismatch at frame ${i}`);
    assert.equal(
      packets[i].data.buffer.byteLength,
      packets[i].data.byteLength,
      `frame ${i} must not retain an oversized backing buffer`,
    );
  }
  assert.ok(
    sliceCopiedBytes <= flacBytes.length * 2,
    `expected FLAC slice copies (${sliceCopiedBytes} B) <= 2x input (${flacBytes.length * 2} B)`,
  );
});

test("openMp3Demuxer and scanMp3DecodedBounds cursor compaction preserves frames across multi-block refills, stops at ID3v1 TAG, respects abort, and keeps slice copies <= 2x input", async () => {
  const { openMp3Demuxer, scanMp3DecodedBounds } = await import(demuxerUrl);

  // MPEG-1 Layer 3, 128 kbps, 44.1 kHz, stereo, no padding => 417 bytes, 1152 samples/frame.
  const frameLen = 417;
  const samplesPerFrame = 1152;
  const sampleRate = 44100;
  const channels = 2;
  const frameCount = 2000; // 834,000 bytes > 3 * 256 KiB

  const expectedFrames = [];
  for (let i = 0; i < frameCount; i++) {
    const frame = new Uint8Array(frameLen);
    frame[0] = 0xff;
    frame[1] = 0xfb;
    frame[2] = 0x90;
    frame[3] = 0x00;
    frame.fill((i * 13 + 5) & 0xff, 4);
    frame[4] = (i >> 8) & 0xff;
    frame[5] = i & 0xff;
    expectedFrames.push(frame);
  }

  // Trailing 128-byte ID3v1 tag containing a fake MP3 sync header to ensure TAG stops parsing.
  const id3v1 = new Uint8Array(128);
  id3v1.set(new TextEncoder().encode("TAG"), 0);
  id3v1.set([0xff, 0xfb, 0x90, 0x00], 32);

  const mp3Bytes = concatUint8(...expectedFrames, id3v1);
  assert.ok(mp3Bytes.length > 3 * 256 * 1024, "MP3 fixture must span multiple 256 KiB blocks");

  let sliceCopiedBytes = 0;
  const origSlice = Uint8Array.prototype.slice;
  Uint8Array.prototype.slice = function (start, end) {
    const result = origSlice.call(this, start, end);
    sliceCopiedBytes += result.byteLength;
    return result;
  };

  const packets = [];
  try {
    const demuxer = await openMp3Demuxer(
      createVirtualSliceFile({
        name: "multi-block-cursor.mp3",
        type: "audio/mpeg",
        size: mp3Bytes.length,
        readRange: (s, e) => mp3Bytes.subarray(s, e),
      }),
    );
    assert.ok(demuxer);
    assert.equal(demuxer.config.codec, "mp3");
    assert.equal(demuxer.config.sampleRate, sampleRate);
    assert.equal(demuxer.config.numberOfChannels, channels);
    for await (const pkt of demuxer.packets()) {
      packets.push(pkt);
    }
  } finally {
    Uint8Array.prototype.slice = origSlice;
  }

  assert.equal(packets.length, frameCount);
  for (let i = 0; i < packets.length; i++) {
    const expectedTs = Math.round(((i * samplesPerFrame) / sampleRate) * 1_000_000);
    const expectedDur = Math.round((samplesPerFrame / sampleRate) * 1_000_000);
    assert.equal(packets[i].timestampUs, expectedTs, `timestamp mismatch at frame ${i}`);
    assert.equal(packets[i].durationUs, expectedDur, `duration mismatch at frame ${i}`);
    assert.deepEqual(packets[i].data, expectedFrames[i], `payload mismatch at frame ${i}`);
    assert.equal(
      packets[i].data.buffer.byteLength,
      packets[i].data.byteLength,
      `frame ${i} must not retain an oversized backing buffer`,
    );
  }
  assert.ok(
    sliceCopiedBytes <= mp3Bytes.length * 2,
    `expected openMp3Demuxer slice copies (${sliceCopiedBytes} B) <= 2x input (${mp3Bytes.length * 2} B)`,
  );

  // Verify scanMp3DecodedBounds across multi-block refills with <= 2x slice copies.
  let boundsSliceCopiedBytes = 0;
  Uint8Array.prototype.slice = function (start, end) {
    const result = origSlice.call(this, start, end);
    boundsSliceCopiedBytes += result.byteLength;
    return result;
  };
  let bounds;
  try {
    bounds = await scanMp3DecodedBounds(
      createVirtualSliceFile({
        name: "multi-block-bounds.mp3",
        type: "audio/mpeg",
        size: mp3Bytes.length,
        readRange: (s, e) => mp3Bytes.subarray(s, e),
      }),
    );
  } finally {
    Uint8Array.prototype.slice = origSlice;
  }
  assert.ok(bounds);
  assert.equal(bounds.exceeded, null);
  assert.ok(
    Math.abs(bounds.durationSeconds - (frameCount * samplesPerFrame) / sampleRate) < 1e-6,
    `unexpected durationSeconds: ${bounds.durationSeconds}`,
  );
  assert.equal(bounds.float32Bytes, frameCount * samplesPerFrame * channels * 4);
  assert.ok(
    boundsSliceCopiedBytes <= mp3Bytes.length * 2,
    `expected scanMp3DecodedBounds slice copies (${boundsSliceCopiedBytes} B) <= 2x input (${mp3Bytes.length * 2} B)`,
  );

  // Verify mid-stream abort for scanMp3DecodedBounds stops before reading all blocks.
  const boundsAbort = new AbortController();
  let boundsReads = 0;
  const abortedBounds = await scanMp3DecodedBounds(
    createVirtualSliceFile({
      name: "abort-bounds.mp3",
      type: "audio/mpeg",
      size: mp3Bytes.length,
      readRange: (s, e) => {
        boundsReads++;
        if (boundsReads >= 3) {
          boundsAbort.abort();
        }
        return mp3Bytes.subarray(s, e);
      },
    }),
    { signal: boundsAbort.signal },
  );
  assert.equal(abortedBounds, null);
  assert.ok(boundsReads <= 3, `expected scanMp3DecodedBounds to stop on abort, got ${boundsReads} reads`);

  // Verify mid-stream abort for openMp3Demuxer stops without reading remaining blocks.
  const demuxAbort = new AbortController();
  let demuxReads = 0;
  const abortDemuxer = await openMp3Demuxer(
    createVirtualSliceFile({
      name: "abort-demux.mp3",
      type: "audio/mpeg",
      size: mp3Bytes.length,
      readRange: (s, e) => {
        demuxReads++;
        return mp3Bytes.subarray(s, e);
      },
    }),
  );
  assert.ok(abortDemuxer);
  const partialPackets = [];
  for await (const pkt of abortDemuxer.packets(demuxAbort.signal)) {
    partialPackets.push(pkt);
    if (partialPackets.length === 5) {
      demuxAbort.abort();
    }
  }
  assert.equal(partialPackets.length, 5);
  assert.ok(demuxReads <= 3, `expected openMp3Demuxer to stop on abort, got ${demuxReads} reads`);
});

test("scanMp3DecodedBounds retains trailing 3 bytes across >256 KiB non-frame garbage spans without losing straddling MP3 frames", async () => {
  const { scanMp3DecodedBounds } = await import(demuxerUrl);

  const frameLen = 417;
  const samplesPerFrame = 1152;
  const sampleRate = 44100;
  const channels = 2;
  const makeMp3Frame = (tag) => {
    const f = new Uint8Array(frameLen);
    f[0] = 0xff;
    f[1] = 0xfb;
    f[2] = 0x90;
    f[3] = 0x00;
    f.fill(tag & 0xff, 4);
    return f;
  };

  // Two consecutive frames at offset 0 satisfy findFirstMp3FrameOffset sync verification,
  // then garbage so Frame 2 starts at 256 KiB - 3 (its 4-byte header straddles the first
  // 256 KiB read boundary), then >256 KiB garbage so Frame 3 straddles the next boundary at -2 bytes.
  const blockBytes = 256 * 1024;
  const frame0 = makeMp3Frame(0x11);
  const frame1 = makeMp3Frame(0x12);
  const gap1 = new Uint8Array(blockBytes - 3 - frameLen * 2);
  const frame2 = makeMp3Frame(0x22);
  const gap2 = new Uint8Array(blockBytes - 2 - (frameLen - 3));
  const frame3 = makeMp3Frame(0x33);

  const mp3Bytes = concatUint8(frame0, frame1, gap1, frame2, gap2, frame3);
  const result = await scanMp3DecodedBounds(
    createVirtualSliceFile({
      name: "straddling-garbage.mp3",
      type: "audio/mpeg",
      size: mp3Bytes.length,
      readRange: (s, e) => mp3Bytes.subarray(s, e),
    }),
  );

  assert.ok(result);
  assert.equal(result.exceeded, null);
  assert.ok(
    Math.abs(result.durationSeconds - (4 * samplesPerFrame) / sampleRate) < 1e-6,
    `expected 4 frames decoded across straddling boundaries, got duration ${result.durationSeconds}`,
  );
  assert.equal(result.float32Bytes, 4 * samplesPerFrame * channels * 4);
});

test("openOggDemuxer cursor compaction preserves packets across multi-block refills, respects abort, and keeps slice copies <= 2x input", async () => {
  const { openOggDemuxer } = await import(demuxerUrl);

  const makeOggPage = ({ headerType, granuleLo, granuleHi, serial, seq, segments, body }) => {
    const out = new Uint8Array(27 + segments.length + body.length);
    const v = new DataView(out.buffer);
    out.set(new TextEncoder().encode("OggS"), 0);
    out[4] = 0;
    out[5] = headerType;
    v.setUint32(6, granuleLo >>> 0, true);
    v.setUint32(10, granuleHi >>> 0, true);
    v.setUint32(14, serial >>> 0, true);
    v.setUint32(18, seq >>> 0, true);
    v.setUint32(22, 0, true);
    out[26] = segments.length;
    out.set(segments, 27);
    out.set(body, 27 + segments.length);
    return out;
  };

  const OPUS_SERIAL = 0x22446688;
  const opusHead = new Uint8Array(19);
  opusHead.set(new TextEncoder().encode("OpusHead"), 0);
  opusHead[8] = 1;
  opusHead[9] = 2;
  new DataView(opusHead.buffer).setUint16(10, 312, true);

  const opusTags = new Uint8Array(24);
  opusTags.set(new TextEncoder().encode("OpusTags"), 0);

  const pages = [
    makeOggPage({
      headerType: 0x02,
      granuleLo: 0,
      granuleHi: 0,
      serial: OPUS_SERIAL,
      seq: 0,
      segments: [opusHead.length],
      body: opusHead,
    }),
    makeOggPage({
      headerType: 0x00,
      granuleLo: 0,
      granuleHi: 0,
      serial: OPUS_SERIAL,
      seq: 1,
      segments: [opusTags.length],
      body: opusTags,
    }),
  ];

  // 420 multi-segment packets x 2000 bytes = ~855 KiB (> 3 * 256 KiB)
  const packetCount = 420;
  const expectedPayloads = [];
  const expectedTimestamps = [];
  for (let i = 0; i < packetCount; i++) {
    const payload = new Uint8Array(2000);
    payload.fill((i * 17 + 9) & 0xff);
    payload[0] = (i >> 8) & 0xff;
    payload[1] = i & 0xff;
    expectedPayloads.push(payload);
    const granule = (i + 1) * 960;
    expectedTimestamps.push(Math.round((granule / 48000) * 1_000_000));
    const segments = [255, 255, 255, 255, 255, 255, 255, 215]; // 7*255 + 215 = 2000
    pages.push(
      makeOggPage({
        headerType: i === packetCount - 1 ? 0x04 : 0x00,
        granuleLo: granule,
        granuleHi: 0,
        serial: OPUS_SERIAL,
        seq: i + 2,
        segments,
        body: payload,
      }),
    );
  }

  const oggBytes = concatUint8(...pages);
  assert.ok(oggBytes.length > 3 * 256 * 1024, "Ogg fixture must span multiple 256 KiB blocks");

  let sliceCopiedBytes = 0;
  const origSlice = Uint8Array.prototype.slice;
  Uint8Array.prototype.slice = function (start, end) {
    const result = origSlice.call(this, start, end);
    sliceCopiedBytes += result.byteLength;
    return result;
  };

  const packets = [];
  try {
    const demuxer = await openOggDemuxer(
      createVirtualSliceFile({
        name: "multi-block-cursor.ogg",
        type: "audio/ogg",
        size: oggBytes.length,
        readRange: (s, e) => oggBytes.subarray(s, e),
      }),
    );
    assert.ok(demuxer);
    assert.equal(demuxer.config.codec, "opus");
    assert.equal(demuxer.config.sampleRate, 48000);
    assert.equal(demuxer.config.numberOfChannels, 2);
    for await (const pkt of demuxer.packets()) {
      packets.push(pkt);
    }
  } finally {
    Uint8Array.prototype.slice = origSlice;
  }

  assert.equal(packets.length, packetCount);
  for (let i = 0; i < packets.length; i++) {
    assert.equal(packets[i].timestampUs, expectedTimestamps[i], `timestamp mismatch at packet ${i}`);
    assert.deepEqual(packets[i].data, expectedPayloads[i], `payload mismatch at packet ${i}`);
    assert.equal(
      packets[i].data.buffer.byteLength,
      packets[i].data.byteLength,
      `packet ${i} must not retain an oversized backing buffer`,
    );
  }
  assert.ok(
    sliceCopiedBytes <= oggBytes.length * 2,
    `expected openOggDemuxer slice copies (${sliceCopiedBytes} B) <= 2x input (${oggBytes.length * 2} B)`,
  );

  // Verify mid-stream abort stops without reading remaining blocks.
  const abortController = new AbortController();
  let reads = 0;
  const abortDemuxer = await openOggDemuxer(
    createVirtualSliceFile({
      name: "abort-cursor.ogg",
      type: "audio/ogg",
      size: oggBytes.length,
      readRange: (s, e) => {
        reads++;
        return oggBytes.subarray(s, e);
      },
    }),
  );
  assert.ok(abortDemuxer);
  const partialPackets = [];
  for await (const pkt of abortDemuxer.packets(abortController.signal)) {
    partialPackets.push(pkt);
    if (partialPackets.length === 5) {
      abortController.abort();
    }
  }
  assert.equal(partialPackets.length, 5);
  assert.ok(reads <= 3, `expected openOggDemuxer to stop on abort, got ${reads} reads`);
});

test("openMp4Demuxer rejects when stco/stsc yields fewer samples than stsz declares", async () => {
  const { openMp4Demuxer } = await import(demuxerUrl);

  // Build an M4A where stsz/stts declare 4 samples, but the single chunk in stco/stsc only has 2 samples.
  const ftyp = buildMp4Box("ftyp", new TextEncoder().encode("M4A \0\0\0\0M4A isom"));
  const timescale = 48000;
  const mvhdBody = new Uint8Array(100);
  new DataView(mvhdBody.buffer).setUint32(12, timescale, false);
  new DataView(mvhdBody.buffer).setUint32(16, 4 * 1024, false);
  const mvhd = buildMp4Box("mvhd", mvhdBody);
  const mdhdBody = new Uint8Array(24);
  new DataView(mdhdBody.buffer).setUint32(12, timescale, false);
  new DataView(mdhdBody.buffer).setUint32(16, 4 * 1024, false);
  const mdhd = buildMp4Box("mdhd", mdhdBody);
  const hdlrBody = new Uint8Array(24);
  hdlrBody.set(new TextEncoder().encode("soun"), 8);
  const hdlr = buildMp4Box("hdlr", hdlrBody);
  const mp4aBody = new Uint8Array(28);
  new DataView(mp4aBody.buffer).setUint16(16, 2, false);
  new DataView(mp4aBody.buffer).setUint32(24, timescale << 16, false);
  const mp4a = buildMp4Box("mp4a", mp4aBody);
  const stsdBody = new Uint8Array(8 + mp4a.length);
  new DataView(stsdBody.buffer).setUint32(4, 1, false);
  stsdBody.set(mp4a, 8);
  const stsd = buildMp4Box("stsd", stsdBody);
  const sttsBody = new Uint8Array(16);
  new DataView(sttsBody.buffer).setUint32(4, 1, false);
  new DataView(sttsBody.buffer).setUint32(8, 4, false); // 4 samples
  new DataView(sttsBody.buffer).setUint32(12, 1024, false);
  const stts = buildMp4Box("stts", sttsBody);
  const stscBody = new Uint8Array(20);
  new DataView(stscBody.buffer).setUint32(4, 1, false);
  new DataView(stscBody.buffer).setUint32(8, 1, false);
  new DataView(stscBody.buffer).setUint32(12, 2, false); // only 2 samples per chunk!
  new DataView(stscBody.buffer).setUint32(16, 1, false);
  const stsc = buildMp4Box("stsc", stscBody);
  const stszBody = new Uint8Array(12);
  new DataView(stszBody.buffer).setUint32(4, 16, false);
  new DataView(stszBody.buffer).setUint32(8, 4, false); // stsz declares 4 samples
  const stsz = buildMp4Box("stsz", stszBody);

  const buildWithOffset = (chunkOffset) => {
    const stcoBody = new Uint8Array(12);
    new DataView(stcoBody.buffer).setUint32(4, 1, false); // only 1 chunk
    new DataView(stcoBody.buffer).setUint32(8, chunkOffset, false);
    const stco = buildMp4Box("stco", stcoBody);
    const stbl = buildMp4Box("stbl", concatUint8(stsd, stts, stsc, stsz, stco));
    const minf = buildMp4Box("minf", stbl);
    const mdia = buildMp4Box("mdia", concatUint8(mdhd, hdlr, minf));
    const trak = buildMp4Box("trak", mdia);
    const moov = buildMp4Box("moov", concatUint8(mvhd, trak));
    return concatUint8(ftyp, moov);
  };

  const headerLen = buildWithOffset(0).length;
  const header = buildWithOffset(headerLen + 8);
  const mdat = buildMp4Box("mdat", new Uint8Array(64));
  const fullBytes = concatUint8(header, mdat);

  const demuxer = await openMp4Demuxer(
    createVirtualSliceFile({
      name: "incomplete-sample-table.m4a",
      type: "audio/mp4",
      size: fullBytes.length,
      readRange: (s, e) => fullBytes.subarray(s, e),
    }),
  );
  assert.ok(demuxer);
  const emitted = [];
  await assert.rejects(
    async () => {
      for await (const pkt of demuxer.packets()) {
        emitted.push(pkt);
      }
    },
    /Incomplete MP4 sample table/,
  );
  assert.equal(emitted.length, 2);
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

// ---------------------------------------------------------------------------
// Hardened streaming demuxers & unknown-duration fallback size guard tests
// ---------------------------------------------------------------------------

function makeBox(type, ...parts) {
  const bodyLen = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(8 + bodyLen);
  const view = new DataView(out.buffer);
  view.setUint32(0, out.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  let off = 8;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function makeFullBox(type, version, flags, ...parts) {
  const header = new Uint8Array([
    version & 0xff,
    (flags >> 16) & 0xff,
    (flags >> 8) & 0xff,
    flags & 0xff,
  ]);
  return makeBox(type, header, ...parts);
}

function joinBytes(...arrays) {
  const total = arrays.reduce((s, a) => s + a.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrays) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

function makeSliceableFile(bytes, name, type) {
  return {
    name,
    size: bytes.byteLength,
    type,
    slice(start = 0, end = bytes.byteLength) {
      const sub = bytes.slice(start, end);
      return {
        async arrayBuffer() {
          return sub.buffer;
        },
      };
    },
    async arrayBuffer() {
      return bytes.slice().buffer;
    },
  };
}

function buildMinimalMp4({
  entryType,
  entryVersion = 0,
  sampleRate = 48000,
  channels = 2,
  childBox,
  samples = [new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd]), new Uint8Array([0x11, 0x22, 0x33])],
}) {
  const ftyp = makeBox("ftyp", new TextEncoder().encode("isom\x00\x00\x02\x00isom"));
  const mvhdBody = new Uint8Array(96);
  const mvhdView = new DataView(mvhdBody.buffer);
  mvhdView.setUint32(8, sampleRate, false); // timescale
  mvhdView.setUint32(12, sampleRate * 2, false); // duration = 2s
  const mvhd = makeFullBox("mvhd", 0, 0, mvhdBody);

  const tkhdBody = new Uint8Array(80);
  new DataView(tkhdBody.buffer).setUint32(8, 1, false); // track_ID = 1
  const tkhd = makeFullBox("tkhd", 0, 3, tkhdBody);

  const mdhdBody = new Uint8Array(20);
  new DataView(mdhdBody.buffer).setUint32(8, sampleRate, false);
  new DataView(mdhdBody.buffer).setUint32(12, sampleRate * 2, false);
  const mdhd = makeFullBox("mdhd", 0, 0, mdhdBody);

  const hdlrBody = new Uint8Array(20);
  hdlrBody.set(new TextEncoder().encode("soun"), 4);
  const hdlr = makeFullBox("hdlr", 0, 0, hdlrBody);

  let sampleEntryHeader;
  if (entryVersion === 1) {
    sampleEntryHeader = new Uint8Array(44); // 28 base + 16 QT v1 fields
    const v = new DataView(sampleEntryHeader.buffer);
    v.setUint16(6, 1, false); // data_reference_index
    v.setUint16(8, 1, false); // version = 1
    v.setUint16(16, channels, false);
    v.setUint16(18, 16, false);
    v.setUint32(24, sampleRate << 16, false);
  } else if (entryVersion === 2) {
    sampleEntryHeader = new Uint8Array(64); // 28 base + 36 QT v2 fields
    const v = new DataView(sampleEntryHeader.buffer);
    v.setUint16(6, 1, false);
    v.setUint16(8, 2, false); // version = 2
    v.setUint16(16, 3, false);
    v.setUint16(18, 16, false);
    v.setUint32(24, 0x00010000, false);
    v.setUint32(28, 72, false); // sizeOfStructOnly
    v.setFloat64(32, sampleRate, false); // audioSampleRate (float64)
    v.setUint32(40, channels, false); // numAudioChannels
  } else {
    sampleEntryHeader = new Uint8Array(28);
    const v = new DataView(sampleEntryHeader.buffer);
    v.setUint16(6, 1, false);
    v.setUint16(8, 0, false);
    v.setUint16(16, channels, false);
    v.setUint16(18, 16, false);
    v.setUint32(24, sampleRate << 16, false);
  }
  const sampleEntry = makeBox(entryType, sampleEntryHeader, childBox);
  const stsdCount = new Uint8Array(4);
  new DataView(stsdCount.buffer).setUint32(0, 1, false);
  const stsd = makeFullBox("stsd", 0, 0, stsdCount, sampleEntry);

  const sttsBody = new Uint8Array(12);
  const sttsView = new DataView(sttsBody.buffer);
  sttsView.setUint32(0, 1, false);
  sttsView.setUint32(4, samples.length, false);
  sttsView.setUint32(8, 1024, false);
  const stts = makeFullBox("stts", 0, 0, sttsBody);

  const stscBody = new Uint8Array(16);
  const stscView = new DataView(stscBody.buffer);
  stscView.setUint32(0, 1, false);
  stscView.setUint32(4, 1, false);
  stscView.setUint32(8, samples.length, false);
  stscView.setUint32(12, 1, false);
  const stsc = makeFullBox("stsc", 0, 0, stscBody);

  const stszBody = new Uint8Array(8 + samples.length * 4);
  const stszView = new DataView(stszBody.buffer);
  stszView.setUint32(0, 0, false);
  stszView.setUint32(4, samples.length, false);
  samples.forEach((s, i) => stszView.setUint32(8 + i * 4, s.length, false));
  const stsz = makeFullBox("stsz", 0, 0, stszBody);

  const buildWithOffset = (mdatDataOffset) => {
    const stcoBody = new Uint8Array(8);
    new DataView(stcoBody.buffer).setUint32(0, 1, false);
    new DataView(stcoBody.buffer).setUint32(4, mdatDataOffset, false);
    const stco = makeFullBox("stco", 0, 0, stcoBody);
    const stbl = makeBox("stbl", stsd, stts, stsc, stsz, stco);
    const minf = makeBox("minf", stbl);
    const mdia = makeBox("mdia", mdhd, hdlr, minf);
    const trak = makeBox("trak", tkhd, mdia);
    const moov = makeBox("moov", mvhd, trak);
    return moov;
  };

  const probeMoov = buildWithOffset(0);
  const mdatDataOffset = ftyp.length + probeMoov.length + 8;
  const moov = buildWithOffset(mdatDataOffset);
  const mdat = makeBox("mdat", ...samples);
  return joinBytes(ftyp, moov, mdat);
}

test("openMp4Demuxer parses QuickTime v1/v2 AudioSampleEntry, optional ES_Descriptor flags, MP4 Opus dOps->OpusHead, and MP4 FLAC dfLa->fLaC", async () => {
  const { openMp4Demuxer } = await import(demuxerUrl);

  // 1. QuickTime v1 AudioSampleEntry + ES_Descriptor with streamDependenceFlag (0x80), URL_Flag (0x40), OCRstreamFlag (0x20)
  const asc = new Uint8Array([0x11, 0x90]); // AAC-LC 48 kHz stereo
  const dsi = new Uint8Array([0x05, asc.length, ...asc]);
  const dcdBody = new Uint8Array(13);
  dcdBody[0] = 0x40; // MPEG-4 Audio
  const dcd = joinBytes(new Uint8Array([0x04, dcdBody.length + dsi.length]), dcdBody, dsi);
  const urlBytes = new TextEncoder().encode("https://x");
  const esDescHeader = joinBytes(
    new Uint8Array([0x00, 0x01, 0xe0]), // ES_ID=1, flags = 0x80 | 0x40 | 0x20
    new Uint8Array([0x00, 0x02]), // dependsOn_ES_ID
    new Uint8Array([urlBytes.length]),
    urlBytes,
    new Uint8Array([0x00, 0x03]), // OCR_ES_Id
  );
  const esDesc = joinBytes(
    new Uint8Array([0x03, esDescHeader.length + dcd.length]),
    esDescHeader,
    dcd,
  );
  const esdsBox = makeFullBox("esds", 0, 0, esDesc);

  const qtV1Bytes = buildMinimalMp4({
    entryType: "mp4a",
    entryVersion: 1,
    sampleRate: 48000,
    channels: 2,
    childBox: esdsBox,
  });
  const qtV1Demuxer = await openMp4Demuxer(
    makeSliceableFile(qtV1Bytes, "qt-v1.m4a", "audio/mp4"),
  );
  assert.ok(qtV1Demuxer, "QuickTime v1 MP4 should open");
  assert.equal(qtV1Demuxer.config.codec, "mp4a.40.2");
  assert.equal(qtV1Demuxer.config.sampleRate, 48000);
  assert.equal(qtV1Demuxer.config.numberOfChannels, 2);
  assert.deepEqual(qtV1Demuxer.config.description, asc);
  const qtV1Packets = [];
  for await (const p of qtV1Demuxer.packets()) qtV1Packets.push(p);
  assert.equal(qtV1Packets.length, 2);
  assert.deepEqual(qtV1Packets[0].data, new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd]));

  // 2. QuickTime v2 AudioSampleEntry with esds wrapped inside QuickTime wave atom
  const waveBox = makeBox("wave", esdsBox);
  const qtV2Bytes = buildMinimalMp4({
    entryType: "mp4a",
    entryVersion: 2,
    sampleRate: 44100,
    channels: 1,
    childBox: waveBox,
  });
  const qtV2Demuxer = await openMp4Demuxer(
    makeSliceableFile(qtV2Bytes, "qt-v2.m4a", "audio/mp4"),
  );
  assert.ok(qtV2Demuxer, "QuickTime v2 MP4 should open");
  assert.equal(qtV2Demuxer.config.codec, "mp4a.40.2");
  assert.equal(qtV2Demuxer.config.sampleRate, 44100);
  assert.equal(qtV2Demuxer.config.numberOfChannels, 1);
  assert.deepEqual(qtV2Demuxer.config.description, asc);

  // 3. MP4 Opus with dOps -> valid RFC 7845 OpusHead description (LE fields, version 1)
  const dOpsPayload = new Uint8Array(11);
  const dOpsView = new DataView(dOpsPayload.buffer);
  dOpsPayload[0] = 0; // dOps version = 0
  dOpsPayload[1] = 2; // 2 channels
  dOpsView.setUint16(2, 312, false); // PreSkip (BE)
  dOpsView.setUint32(4, 48000, false); // InputSampleRate (BE)
  dOpsView.setInt16(8, -128, false); // OutputGain (BE)
  dOpsPayload[10] = 0; // ChannelMappingFamily
  const dOpsBox = makeBox("dOps", dOpsPayload);

  const mp4OpusBytes = buildMinimalMp4({
    entryType: "Opus",
    sampleRate: 48000,
    channels: 2,
    childBox: dOpsBox,
  });
  const opusDemuxer = await openMp4Demuxer(
    makeSliceableFile(mp4OpusBytes, "opus.mp4", "audio/mp4"),
  );
  assert.ok(opusDemuxer, "MP4 Opus should open");
  assert.equal(opusDemuxer.config.codec, "opus");
  assert.equal(opusDemuxer.config.sampleRate, 48000);
  assert.equal(opusDemuxer.config.numberOfChannels, 2);
  const opusDesc = opusDemuxer.config.description;
  assert.ok(opusDesc && opusDesc.length === 19, "OpusHead should be 19 bytes");
  assert.equal(new TextDecoder().decode(opusDesc.subarray(0, 8)), "OpusHead");
  assert.equal(opusDesc[8], 1, "OpusHead version must be 1");
  assert.equal(opusDesc[9], 2, "OpusHead channel count");
  const opusDescView = new DataView(opusDesc.buffer, opusDesc.byteOffset, opusDesc.byteLength);
  assert.equal(opusDescView.getUint16(10, true), 312, "PreSkip must be little-endian");
  assert.equal(opusDescView.getUint32(12, true), 48000, "InputSampleRate must be little-endian");
  assert.equal(opusDescView.getInt16(16, true), -128, "OutputGain must be little-endian");
  assert.equal(opusDesc[18], 0, "ChannelMappingFamily");

  // 4. MP4 FLAC with dfLa -> description must start with "fLaC" marker + metadata blocks
  const streamInfoBlock = new Uint8Array(38);
  streamInfoBlock[0] = 0x80; // last metadata block, type 0 (STREAMINFO)
  streamInfoBlock[3] = 34; // length = 34
  const dfLaBox = makeFullBox("dfLa", 0, 0, streamInfoBlock);

  const mp4FlacBytes = buildMinimalMp4({
    entryType: "fLaC",
    sampleRate: 48000,
    channels: 2,
    childBox: dfLaBox,
  });
  const flacDemuxer = await openMp4Demuxer(
    makeSliceableFile(mp4FlacBytes, "flac.mp4", "audio/mp4"),
  );
  assert.ok(flacDemuxer, "MP4 FLAC should open");
  assert.equal(flacDemuxer.config.codec, "flac");
  const flacDesc = flacDemuxer.config.description;
  assert.ok(flacDesc && flacDesc.length === 4 + streamInfoBlock.length);
  assert.equal(new TextDecoder().decode(flacDesc.subarray(0, 4)), "fLaC");
  assert.deepEqual(flacDesc.subarray(4), streamInfoBlock);
});

test("openMp4Demuxer streams fragmented MP4 (moof/traf/trun) audio track packets and skips non-audio trafs", async () => {
  const { openMp4Demuxer } = await import(demuxerUrl);

  const ftyp = makeBox("ftyp", new TextEncoder().encode("iso5\x00\x00\x02\x00iso5mp41"));
  // mvhd with duration = 0 (typical for fragmented MP4)
  const mvhdBody = new Uint8Array(96);
  new DataView(mvhdBody.buffer).setUint32(8, 1000, false);
  new DataView(mvhdBody.buffer).setUint32(12, 0, false);
  const mvhd = makeFullBox("mvhd", 0, 0, mvhdBody);

  // Track 1: video (ignored)
  const vTkhdBody = new Uint8Array(80);
  new DataView(vTkhdBody.buffer).setUint32(8, 1, false);
  const vTkhd = makeFullBox("tkhd", 0, 3, vTkhdBody);
  const vHdlrBody = new Uint8Array(20);
  vHdlrBody.set(new TextEncoder().encode("vide"), 4);
  const vTrak = makeBox("trak", vTkhd, makeBox("mdia", makeFullBox("hdlr", 0, 0, vHdlrBody)));

  // Track 2: audio (AAC, empty stsz)
  const aTkhdBody = new Uint8Array(80);
  new DataView(aTkhdBody.buffer).setUint32(8, 2, false);
  const aTkhd = makeFullBox("tkhd", 0, 3, aTkhdBody);
  const aMdhdBody = new Uint8Array(20);
  new DataView(aMdhdBody.buffer).setUint32(8, 48000, false);
  const aMdhd = makeFullBox("mdhd", 0, 0, aMdhdBody);
  const aHdlrBody = new Uint8Array(20);
  aHdlrBody.set(new TextEncoder().encode("soun"), 4);
  const aHdlr = makeFullBox("hdlr", 0, 0, aHdlrBody);

  const asc = new Uint8Array([0x11, 0x90]);
  const esds = makeFullBox(
    "esds",
    0,
    0,
    new Uint8Array([
      0x03, 0x19, 0x00, 0x02, 0x00,
      0x04, 0x11, 0x40, 0x15, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      0x05, 0x02, ...asc,
    ]),
  );
  const entryHeader = new Uint8Array(28);
  const ehv = new DataView(entryHeader.buffer);
  ehv.setUint16(6, 1, false);
  ehv.setUint16(16, 2, false);
  ehv.setUint16(18, 16, false);
  ehv.setUint32(24, 48000 << 16, false);
  const stsdCount = new Uint8Array([0, 0, 0, 1]);
  const stsd = makeFullBox("stsd", 0, 0, stsdCount, makeBox("mp4a", entryHeader, esds));
  const emptyStsz = makeFullBox("stsz", 0, 0, new Uint8Array(8));
  const emptyStts = makeFullBox("stts", 0, 0, new Uint8Array(4));
  const emptyStsc = makeFullBox("stsc", 0, 0, new Uint8Array(4));
  const emptyStco = makeFullBox("stco", 0, 0, new Uint8Array(4));
  const aTrak = makeBox(
    "trak",
    aTkhd,
    makeBox("mdia", aMdhd, aHdlr, makeBox("minf", makeBox("stbl", stsd, emptyStts, emptyStsc, emptyStsz, emptyStco))),
  );

  // mvex -> trex for track 2 with default_sample_duration = 1024, default_sample_size = 4
  const trexBody = new Uint8Array(20);
  const trexView = new DataView(trexBody.buffer);
  trexView.setUint32(0, 2, false); // track_ID = 2
  trexView.setUint32(4, 1, false); // default_sample_description_index
  trexView.setUint32(8, 1024, false); // default_sample_duration
  trexView.setUint32(12, 4, false); // default_sample_size
  const mvex = makeBox("mvex", makeFullBox("trex", 0, 0, trexBody));
  const moov = makeBox("moov", mvhd, vTrak, aTrak, mvex);

  const buildFragment = ({ videoPayload, audioSamples, baseDecodeTime, useExplicitSizes }) => {
    // Video traf (track 1)
    const vTfhdBody = new Uint8Array(4);
    new DataView(vTfhdBody.buffer).setUint32(0, 1, false);
    const vTfhd = makeFullBox("tfhd", 0, 0x020000, vTfhdBody);
    const vTrunBody = new Uint8Array(12);
    const vTrunView = new DataView(vTrunBody.buffer);
    vTrunView.setUint32(0, 1, false); // 1 sample
    vTrunView.setInt32(4, 0, false); // placeholder
    vTrunView.setUint32(8, videoPayload.length, false);
    const vTraf = makeBox("traf", vTfhd, makeFullBox("trun", 0, 0x000201, vTrunBody));

    // Audio traf (track 2)
    const aTfhdBody = new Uint8Array(4);
    new DataView(aTfhdBody.buffer).setUint32(0, 2, false);
    const aTfhd = makeFullBox("tfhd", 0, 0x020000, aTfhdBody); // default-base-is-moof
    const tfdtBody = new Uint8Array(8);
    new DataView(tfdtBody.buffer).setBigUint64(0, BigInt(baseDecodeTime), false);
    const tfdt = makeFullBox("tfdt", 1, 0, tfdtBody);

    const buildMoofWithAudioOffset = (audioDataOffset) => {
      let trunFlags = 0x000001; // data-offset-present
      let entryBytes = new Uint8Array(0);
      if (useExplicitSizes) {
        trunFlags |= 0x000300; // sample-duration-present | sample-size-present
        entryBytes = new Uint8Array(audioSamples.length * 8);
        const ev = new DataView(entryBytes.buffer);
        audioSamples.forEach((s, i) => {
          ev.setUint32(i * 8, 960, false);
          ev.setUint32(i * 8 + 4, s.length, false);
        });
      }
      const trunHead = new Uint8Array(8);
      const thv = new DataView(trunHead.buffer);
      thv.setUint32(0, audioSamples.length, false);
      thv.setInt32(4, audioDataOffset, false);
      const aTrun = makeFullBox("trun", 0, trunFlags, trunHead, entryBytes);
      const aTraf = makeBox("traf", aTfhd, tfdt, aTrun);
      return makeBox("moof", vTraf, aTraf);
    };

    const probeMoof = buildMoofWithAudioOffset(0);
    // Audio data starts right after moof + mdat header (8) + videoPayload
    const audioDataOffset = probeMoof.length + 8 + videoPayload.length;
    const moof = buildMoofWithAudioOffset(audioDataOffset);
    const mdat = makeBox("mdat", videoPayload, ...audioSamples);
    return joinBytes(moof, mdat);
  };

  const frag1 = buildFragment({
    videoPayload: new Uint8Array([0xfe, 0xed, 0xfa, 0xce]),
    audioSamples: [new Uint8Array([1, 2, 3, 4, 5]), new Uint8Array([6, 7, 8])],
    baseDecodeTime: 0,
    useExplicitSizes: true,
  });
  const frag2 = buildFragment({
    videoPayload: new Uint8Array([0xde, 0xad]),
    audioSamples: [new Uint8Array([9, 10, 11, 12]), new Uint8Array([13, 14, 15, 16])],
    baseDecodeTime: 1920,
    useExplicitSizes: false, // exercises trex defaultSampleDuration (1024) and defaultSampleSize (4)
  });

  const fmp4Bytes = joinBytes(ftyp, moov, frag1, frag2);
  let maxSliceBytes = 0;
  const file = {
    name: "obs-recording.mp4",
    size: fmp4Bytes.byteLength,
    type: "video/mp4",
    slice(start = 0, end = fmp4Bytes.byteLength) {
      maxSliceBytes = Math.max(maxSliceBytes, end - start);
      const sub = fmp4Bytes.slice(start, end);
      return { async arrayBuffer() { return sub.buffer; } };
    },
  };

  const demuxer = await openMp4Demuxer(file);
  assert.ok(demuxer, "fragmented MP4 must open instead of returning null");
  assert.equal(demuxer.config.codec, "mp4a.40.2");
  assert.deepEqual(demuxer.config.description, asc);

  const packets = [];
  for await (const p of demuxer.packets()) packets.push(p);
  assert.equal(packets.length, 4);
  assert.deepEqual(packets[0].data, new Uint8Array([1, 2, 3, 4, 5]));
  assert.equal(packets[0].timestampUs, 0);
  assert.equal(packets[0].durationUs, 20000);
  assert.deepEqual(packets[1].data, new Uint8Array([6, 7, 8]));
  assert.equal(packets[1].timestampUs, 20000);
  assert.deepEqual(packets[2].data, new Uint8Array([9, 10, 11, 12]));
  assert.equal(packets[2].timestampUs, 40000);
  assert.deepEqual(packets[3].data, new Uint8Array([13, 14, 15, 16]));
  assert.ok(maxSliceBytes <= 256 * 1024);
});

test("WAVE_FORMAT_EXTENSIBLE (0xFFFE) 48 kHz 24-bit stereo PCM and 32-bit float WAV stream through runStreamingDecode without WebCodecs", async () => {
  const { parseWavHeader } = await import(demuxerUrl);
  const { runStreamingDecode, WebCodecsUnsupportedError } = await import(decodeEngineUrl);

  const buildExtensibleWav = ({ subFormatTag, sampleRate, channels, bitsPerSample, frames }) => {
    const bytesPerSample = bitsPerSample / 8;
    const blockAlign = bytesPerSample * channels;
    const dataSize = frames * blockAlign;
    const fmtSize = 40;
    const buf = new ArrayBuffer(12 + 8 + fmtSize + 8 + dataSize);
    const u8 = new Uint8Array(buf);
    const v = new DataView(buf);
    u8.set(new TextEncoder().encode("RIFF"), 0);
    v.setUint32(4, buf.byteLength - 8, true);
    u8.set(new TextEncoder().encode("WAVE"), 8);
    u8.set(new TextEncoder().encode("fmt "), 12);
    v.setUint32(16, fmtSize, true);
    v.setUint16(20, 0xfffe, true); // WAVE_FORMAT_EXTENSIBLE
    v.setUint16(22, channels, true);
    v.setUint32(24, sampleRate, true);
    v.setUint32(28, sampleRate * blockAlign, true);
    v.setUint16(32, blockAlign, true);
    v.setUint16(34, bitsPerSample, true);
    v.setUint16(36, 22, true); // cbSize
    v.setUint16(38, bitsPerSample, true); // wValidBitsPerSample
    v.setUint32(40, channels === 2 ? 3 : 4, true); // dwChannelMask
    // SubFormat GUID: {0000xxxx-0000-0010-8000-00aa00389b71}
    v.setUint16(44, subFormatTag, true);
    u8.set(
      [0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71],
      46,
    );
    u8.set(new TextEncoder().encode("data"), 60);
    v.setUint32(64, dataSize, true);

    const dataStart = 68;
    for (let f = 0; f < frames; f++) {
      const sample = Math.sin((2 * Math.PI * 440 * f) / sampleRate) * 0.5;
      for (let c = 0; c < channels; c++) {
        const o = dataStart + f * blockAlign + c * bytesPerSample;
        if (subFormatTag === 3 && bitsPerSample === 32) {
          v.setFloat32(o, sample, true);
        } else if (bitsPerSample === 24) {
          const int24 = Math.round(sample * 8388607);
          u8[o] = int24 & 0xff;
          u8[o + 1] = (int24 >> 8) & 0xff;
          u8[o + 2] = (int24 >> 16) & 0xff;
        }
      }
    }
    return u8;
  };

  // 1. 48 kHz 24-bit stereo PCM (0xFFFE, SubFormat 0x0001)
  const pcm24Bytes = buildExtensibleWav({
    subFormatTag: 1,
    sampleRate: 48000,
    channels: 2,
    bitsPerSample: 24,
    frames: 48000, // 1 second
  });
  const pcm24File = makeSliceableFile(pcm24Bytes, "recorder-24bit.wav", "audio/wav");
  const header24 = await parseWavHeader(pcm24File);
  assert.ok(header24);
  assert.equal(header24.audioFormat, 0xfffe);
  assert.equal(header24.subFormat, 1);
  assert.equal(header24.bitsPerSample, 24);

  const chunks24 = [];
  for await (const c of runStreamingDecode(pcm24File, {
    AudioDecoderCtor: undefined,
    EncodedAudioChunkCtor: undefined,
  })) {
    chunks24.push(c);
  }
  assert.equal(chunks24.length, 1);
  assert.equal(chunks24[0].pcm.byteLength, 16000 * 2);

  // 2. 48 kHz 32-bit mono IEEE float (0xFFFE, SubFormat 0x0003)
  const float32Bytes = buildExtensibleWav({
    subFormatTag: 3,
    sampleRate: 48000,
    channels: 1,
    bitsPerSample: 32,
    frames: 24000, // 0.5 second
  });
  const float32File = makeSliceableFile(float32Bytes, "float32.wav", "audio/wav");
  const chunks32 = [];
  for await (const c of runStreamingDecode(float32File, {
    AudioDecoderCtor: undefined,
    EncodedAudioChunkCtor: undefined,
  })) {
    chunks32.push(c);
  }
  assert.equal(chunks32.length, 1);
  assert.equal(chunks32[0].pcm.byteLength, 8000 * 2);

  // 3. Unsupported SubFormat (e.g. ADPCM 0x0002) must NOT stream as raw PCM
  const unsupportedBytes = buildExtensibleWav({
    subFormatTag: 2,
    sampleRate: 48000,
    channels: 2,
    bitsPerSample: 24,
    frames: 480,
  });
  const unsupportedFile = makeSliceableFile(unsupportedBytes, "adpcm.wav", "audio/wav");
  await assert.rejects(async () => {
    for await (const chunk of runStreamingDecode(unsupportedFile, {
      AudioDecoderCtor: undefined,
      EncodedAudioChunkCtor: undefined,
    })) {
      assert.fail(`unexpected chunk emitted: ${chunk.pcm.byteLength}`);
    }
  }, WebCodecsUnsupportedError);
});

test("openOggDemuxer skips non-Opus multiplexed serials, multi-page OpusTags, and granule === -1 without timestamp overflow", async () => {
  const { openOggDemuxer } = await import(demuxerUrl);

  const makeOggPage = ({ headerType, granuleLo, granuleHi, serial, seq, segments, body }) => {
    const out = new Uint8Array(27 + segments.length + body.length);
    const v = new DataView(out.buffer);
    out.set(new TextEncoder().encode("OggS"), 0);
    out[4] = 0; // version
    out[5] = headerType;
    v.setUint32(6, granuleLo >>> 0, true);
    v.setUint32(10, granuleHi >>> 0, true);
    v.setUint32(14, serial >>> 0, true);
    v.setUint32(18, seq >>> 0, true);
    v.setUint32(22, 0, true); // crc (unchecked)
    out[26] = segments.length;
    out.set(segments, 27);
    out.set(body, 27 + segments.length);
    return out;
  };

  const VIDEO_SERIAL = 0x11223344;
  const OPUS_SERIAL = 0x55667788;

  // BOS page 0: non-Opus video track
  const videoBosBody = joinBytes(new Uint8Array([0x80]), new TextEncoder().encode("theora-header-data"));
  const p0 = makeOggPage({
    headerType: 0x02,
    granuleLo: 0,
    granuleHi: 0,
    serial: VIDEO_SERIAL,
    seq: 0,
    segments: [videoBosBody.length],
    body: videoBosBody,
  });

  // BOS page 1: OpusHead (2 channels, preSkip 312)
  const opusHead = new Uint8Array(19);
  opusHead.set(new TextEncoder().encode("OpusHead"), 0);
  opusHead[8] = 1;
  opusHead[9] = 2;
  new DataView(opusHead.buffer).setUint16(10, 312, true);
  const p1 = makeOggPage({
    headerType: 0x02,
    granuleLo: 0,
    granuleHi: 0,
    serial: OPUS_SERIAL,
    seq: 0,
    segments: [opusHead.length],
    body: opusHead,
  });

  // Multi-page OpusTags spanning 3 pages (pages 2, 3, 4) with granule = -1 on continuation pages
  const tagsPart1 = new Uint8Array(255);
  tagsPart1.set(new TextEncoder().encode("OpusTags"), 0);
  const tagsPart2 = new Uint8Array(255).fill(0x41);
  const tagsPart3 = new Uint8Array(20).fill(0x42);

  const p2 = makeOggPage({
    headerType: 0x00,
    granuleLo: 0xffffffff,
    granuleHi: 0xffffffff,
    serial: OPUS_SERIAL,
    seq: 1,
    segments: [255],
    body: tagsPart1,
  });
  const p3 = makeOggPage({
    headerType: 0x01,
    granuleLo: 0xffffffff,
    granuleHi: 0xffffffff,
    serial: OPUS_SERIAL,
    seq: 2,
    segments: [255],
    body: tagsPart2,
  });
  // Interleaved video data page that must be skipped
  const pVideoData = makeOggPage({
    headerType: 0x00,
    granuleLo: 999999,
    granuleHi: 0,
    serial: VIDEO_SERIAL,
    seq: 1,
    segments: [6],
    body: new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02]),
  });
  const p4 = makeOggPage({
    headerType: 0x01,
    granuleLo: 0,
    granuleHi: 0,
    serial: OPUS_SERIAL,
    seq: 3,
    segments: [20],
    body: tagsPart3,
  });

  // Audio packet 1 on page with granule = 960 (20 ms)
  const audio1 = new Uint8Array([0x10, 0x20, 0x30, 0x40]);
  const p5 = makeOggPage({
    headerType: 0x00,
    granuleLo: 960,
    granuleHi: 0,
    serial: OPUS_SERIAL,
    seq: 4,
    segments: [audio1.length],
    body: audio1,
  });

  // Audio packet 2 completing on a page with granule === -1 (0xFFFFFFFFFFFFFFFF)
  const audio2 = new Uint8Array([0x50, 0x60, 0x70]);
  const p6 = makeOggPage({
    headerType: 0x00,
    granuleLo: 0xffffffff,
    granuleHi: 0xffffffff,
    serial: OPUS_SERIAL,
    seq: 5,
    segments: [audio2.length],
    body: audio2,
  });

  // Audio packet 3 on final EOS page with granule = 2880 (60 ms)
  const audio3 = new Uint8Array([0x80, 0x90]);
  const p7 = makeOggPage({
    headerType: 0x04,
    granuleLo: 2880,
    granuleHi: 0,
    serial: OPUS_SERIAL,
    seq: 6,
    segments: [audio3.length],
    body: audio3,
  });

  const oggBytes = joinBytes(p0, p1, p2, p3, pVideoData, p4, p5, p6, p7);
  const oggFile = makeSliceableFile(oggBytes, "multiplexed.ogg", "audio/ogg");

  const probed = await probeMediaDuration(oggFile, { disableHtmlAudioFallback: true });
  assert.equal(probed.container, "ogg");
  assert.equal(probed.sampleRate, 48000);
  assert.equal(probed.numberOfChannels, 2);
  assert.ok(
    probed.durationSeconds !== undefined && Math.abs(probed.durationSeconds - (2880 - 312) / 48000) < 1e-6,
    "probeOgg should compute duration from Opus serial final granule",
  );

  const demuxer = await openOggDemuxer(oggFile);
  assert.ok(demuxer, "multiplexed Ogg Opus should open");
  assert.equal(demuxer.config.codec, "opus");
  assert.equal(demuxer.config.numberOfChannels, 2);

  const packets = [];
  for await (const pkt of demuxer.packets()) packets.push(pkt);
  assert.equal(packets.length, 3, "must emit only the 3 Opus audio packets");
  assert.deepEqual(packets[0].data, audio1);
  assert.equal(packets[0].timestampUs, 20000);
  assert.deepEqual(packets[1].data, audio2);
  assert.equal(Number.isSafeInteger(packets[1].timestampUs), true);
  assert.equal(packets[1].timestampUs, 40000, "granule -1 must not overflow timestampUs");
  assert.deepEqual(packets[2].data, audio3);
  assert.equal(packets[2].timestampUs, 60000);
});

test("openWebmDemuxer demuxes 50,000 synthetic frames in linear time without per-element carry copies", async () => {
  const { openWebmDemuxer } = await import(demuxerUrl);

  const ebmlVintSize = (n) => {
    if (n < 0x7f) return new Uint8Array([0x80 | n]);
    if (n < 0x3fff) return new Uint8Array([0x40 | (n >> 8), n & 0xff]);
    if (n < 0x1fffff) return new Uint8Array([0x20 | (n >> 16), (n >> 8) & 0xff, n & 0xff]);
    return new Uint8Array([0x10 | (n >>> 24), (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
  };
  const ebmlElem = (idBytes, body) =>
    joinBytes(new Uint8Array(idBytes), ebmlVintSize(body.length), body);

  const ebmlHeader = ebmlElem([0x1a, 0x45, 0xdf, 0xa3], new Uint8Array([0x42, 0x86, 0x81, 0x01]));
  const info = ebmlElem(
    [0x15, 0x49, 0xa9, 0x66],
    ebmlElem([0x2a, 0xd7, 0xb1], new Uint8Array([0x0f, 0x42, 0x40])), // 1,000,000 ns
  );
  const trackEntry = ebmlElem(
    [0xae],
    joinBytes(
      ebmlElem([0xd7], new Uint8Array([1])), // TrackNumber = 1
      ebmlElem([0x83], new Uint8Array([2])), // TrackType = 2 (audio)
      ebmlElem([0x86], new TextEncoder().encode("A_OPUS")),
    ),
  );
  const tracks = ebmlElem([0x16, 0x54, 0xae, 0x6b], trackEntry);

  const runWebmDemux = async (frameCount) => {
    // Each SimpleBlock: 0xA3 + size(0x88 = 8 bytes) + trackVint(0x81) + relTc(2) + flags(0x80) + 4-byte payload = 10 bytes
    const blockSize = 10;
    const clusterTsElem = ebmlElem([0xe7], new Uint8Array([0]));
    const clusterBody = new Uint8Array(clusterTsElem.length + frameCount * blockSize);
    clusterBody.set(clusterTsElem, 0);
    let pos = clusterTsElem.length;
    for (let i = 0; i < frameCount; i++) {
      clusterBody[pos++] = 0xa3;
      clusterBody[pos++] = 0x88; // 8 bytes payload
      clusterBody[pos++] = 0x81; // track 1
      const relTc = i & 0x7fff;
      clusterBody[pos++] = (relTc >> 8) & 0xff;
      clusterBody[pos++] = relTc & 0xff;
      clusterBody[pos++] = 0x80; // keyframe, no lacing
      clusterBody[pos++] = i & 0xff;
      clusterBody[pos++] = (i >> 8) & 0xff;
      clusterBody[pos++] = 0xaa;
      clusterBody[pos++] = 0x55;
    }
    const cluster = ebmlElem([0x1f, 0x43, 0xb6, 0x75], clusterBody);
    const segmentBody = joinBytes(info, tracks, cluster);
    const webmBytes = joinBytes(ebmlHeader, ebmlElem([0x18, 0x53, 0x80, 0x67], segmentBody));

    const file = makeSliceableFile(webmBytes, "long-lecture.webm", "audio/webm");
    const demuxer = await openWebmDemuxer(file);
    assert.ok(demuxer);

    const t0 = performance.now();
    let count = 0;
    let lastTs = -1;
    for await (const pkt of demuxer.packets()) {
      count++;
      lastTs = pkt.timestampUs;
    }
    return { count, lastTs, elapsedMs: performance.now() - t0 };
  };

  const small = await runWebmDemux(5_000);
  const large = await runWebmDemux(50_000);

  assert.equal(small.count, 5_000);
  assert.equal(large.count, 50_000);
  assert.equal(large.lastTs, ((50_000 - 1) & 0x7fff) * 1000);
  assert.ok(
    large.elapsedMs < 1500,
    `50,000-frame WebM demux took ${large.elapsedMs.toFixed(1)} ms (expected linear time < 1500 ms)`,
  );
  // 10x more frames must scale roughly linearly (quadratic carry.slice would be ~100x)
  const scaleRatio = large.elapsedMs / Math.max(1, small.elapsedMs);
  assert.ok(
    scaleRatio < 25,
    `50k/5k WebM demux scaling ratio ${scaleRatio.toFixed(1)}x indicates non-linear copying`,
  );
});

test("unknown-duration WebM and fragmented MP4 exceeding fallback byte ceiling reject before file.arrayBuffer() or decodeAudioData()", async () => {
  // 1. Unknown-duration WebM (no Duration element in EBML Info), virtual 16 MiB (> 8 MiB ceiling for 512 MiB PCM)
  const webmHeader = new Uint8Array([
    0x1a, 0x45, 0xdf, 0xa3, 0x84, 0x42, 0x86, 0x81, 0x01,
    0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
  ]);
  let webmArrayBufferCalled = false;
  let webmDecodeCalled = false;
  let webmCtxClosed = false;

  const oversizedWebm = {
    name: "mediarecorder-2h.webm",
    size: 16 * 1024 * 1024,
    type: "audio/webm",
    slice(start = 0, end = 16 * 1024 * 1024) {
      const len = Math.min(end - start, webmHeader.length);
      const buf = new Uint8Array(Math.max(0, len));
      if (start < webmHeader.length) {
        buf.set(webmHeader.subarray(start, Math.min(end, webmHeader.length)), 0);
      }
      return { async arrayBuffer() { return buf.buffer; } };
    },
    async arrayBuffer() {
      webmArrayBufferCalled = true;
      throw new Error("file.arrayBuffer() must not be called for oversized unknown-duration WebM");
    },
  };

  await assert.rejects(
    () =>
      decodeAndResampleMedia(oversizedWebm, {
        disableHtmlAudioFallback: true,
        AudioContextCtor: class {
          sampleRate = 48000;
          async decodeAudioData() {
            webmDecodeCalled = true;
            throw new Error("decodeAudioData() must not be called");
          }
          async close() {
            webmCtxClosed = true;
          }
        },
        OfflineAudioContextCtor: class {},
      }),
    /内存/,
  );
  assert.equal(webmArrayBufferCalled, false);
  assert.equal(webmDecodeCalled, false);
  assert.equal(webmCtxClosed, true);

  // 2. Unknown-duration fragmented MP4 (mvhd duration = 0), virtual 16 MiB
  const ftyp = makeBox("ftyp", new TextEncoder().encode("iso5\x00\x00\x02\x00iso5"));
  const mvhdBody = new Uint8Array(96);
  new DataView(mvhdBody.buffer).setUint32(8, 1000, false);
  new DataView(mvhdBody.buffer).setUint32(12, 0, false); // unknown duration
  const fmp4Prefix = joinBytes(ftyp, makeBox("moov", makeFullBox("mvhd", 0, 0, mvhdBody)));

  let fmp4ArrayBufferCalled = false;
  let fmp4DecodeCalled = false;
  const oversizedFmp4 = {
    name: "obs-fragmented.mp4",
    size: 16 * 1024 * 1024,
    type: "video/mp4",
    slice(start = 0, end = 16 * 1024 * 1024) {
      const sliceEnd = Math.min(end, fmp4Prefix.length);
      const sub = start < sliceEnd ? fmp4Prefix.slice(start, sliceEnd) : new Uint8Array(0);
      return { async arrayBuffer() { return sub.buffer; } };
    },
    async arrayBuffer() {
      fmp4ArrayBufferCalled = true;
      throw new Error("file.arrayBuffer() must not be called for oversized unknown-duration fMP4");
    },
  };

  await assert.rejects(
    () =>
      decodeAndResampleMedia(oversizedFmp4, {
        disableHtmlAudioFallback: true,
        AudioContextCtor: class {
          sampleRate = 48000;
          async decodeAudioData() {
            fmp4DecodeCalled = true;
            throw new Error("decodeAudioData() must not be called");
          }
          async close() {}
        },
        OfflineAudioContextCtor: class {},
      }),
    /内存/,
  );
  assert.equal(fmp4ArrayBufferCalled, false);
  assert.equal(fmp4DecodeCalled, false);
});

test("runStreamingDecode drains backpressure via dequeue without mid-stream flush() across addEventListener, ondequeue, and fallback mocks", async () => {
  const frameCount = 40;
  const frameBytes = buildMp3CbrFrame(9, 1); // 384 bytes
  const virtualMp3 = createVirtualSliceFile({
    name: "backpressure.mp3",
    type: "audio/mpeg",
    size: frameBytes.length * frameCount,
    readRange(start, end) {
      const out = new Uint8Array(end - start);
      for (let i = 0; i < out.length; i++) {
        out[i] = frameBytes[(start + i) % frameBytes.length];
      }
      return out;
    },
  });

  const oneSecondPlane = new Float32Array(48000);
  oneSecondPlane.fill(0.05);

  class MockEncodedAudioChunk {
    constructor(init) {
      this.init = init;
    }
  }

  // 1. addEventListener("dequeue") mode
  {
    let flushCalls = 0;
    let maxQueueSize = 0;
    let dequeueDispatches = 0;
    let activeListeners = 0;

    class EventTargetDecoder {
      static async isConfigSupported() {
        return { supported: true };
      }
      constructor({ output }) {
        this._output = output;
        this._listeners = new Set();
        this._pending = [];
        this._draining = false;
        this.state = "unconfigured";
        this.decodeQueueSize = 0;
      }
      addEventListener(type, listener) {
        if (type === "dequeue") {
          this._listeners.add(listener);
          activeListeners = this._listeners.size;
        }
      }
      removeEventListener(type, listener) {
        if (type === "dequeue") {
          this._listeners.delete(listener);
          activeListeners = this._listeners.size;
        }
      }
      configure() {
        this.state = "configured";
      }
      decode(chunk) {
        this._pending.push(chunk);
        this.decodeQueueSize = this._pending.length;
        if (this.decodeQueueSize > maxQueueSize) {
          maxQueueSize = this.decodeQueueSize;
        }
        if (!this._draining && this.decodeQueueSize >= 16) {
          this._draining = true;
          setTimeout(() => {
            this._draining = false;
            if (this.state === "closed") return;
            const batch = this._pending.splice(0, 8);
            this.decodeQueueSize = this._pending.length;
            for (let i = 0; i < batch.length; i++) {
              this._output({
                format: "f32-planar",
                sampleRate: 48000,
                numberOfFrames: 48000,
                numberOfChannels: 1,
                copyTo(dest) {
                  dest.set(oneSecondPlane);
                },
                close() {},
              });
            }
            dequeueDispatches++;
            for (const fn of [...this._listeners]) {
              this._listeners.delete(fn);
              activeListeners = this._listeners.size;
              fn();
            }
          }, 0);
        }
      }
      async flush() {
        flushCalls++;
        while (this._pending.length > 0) {
          this._pending.shift();
          this.decodeQueueSize = this._pending.length;
          this._output({
            format: "f32-planar",
            sampleRate: 48000,
            numberOfFrames: 48000,
            numberOfChannels: 1,
            copyTo(dest) {
              dest.set(oneSecondPlane);
            },
            close() {},
          });
        }
      }
      close() {
        this.state = "closed";
      }
    }

    const chunks = [];
    for await (const chunk of runStreamingDecode(virtualMp3, {
      AudioDecoderCtor: EventTargetDecoder,
      EncodedAudioChunkCtor: MockEncodedAudioChunk,
    })) {
      chunks.push(chunk);
    }

    assert.equal(chunks.length, estimateChunkCount(frameCount));
    assert.ok(maxQueueSize >= 16, `expected queue to reach >= 16, got ${maxQueueSize}`);
    assert.ok(dequeueDispatches >= 2, `expected dequeue dispatches >= 2, got ${dequeueDispatches}`);
    assert.equal(flushCalls, 1, "flush() must only be called once at end-of-stream");
    assert.equal(activeListeners, 0, "dequeue listeners must be cleaned up");
  }

  // 2. ondequeue-only mode (preserves and restores prior handler)
  {
    let flushCalls = 0;
    let priorCalls = 0;
    let restoredHandler = null;
    const initialHandler = () => {
      priorCalls++;
    };

    class OnDequeueDecoder {
      static async isConfigSupported() {
        return { supported: true };
      }
      constructor({ output }) {
        this._output = output;
        this._pending = [];
        this.state = "unconfigured";
        this.decodeQueueSize = 0;
        this.ondequeue = initialHandler;
      }
      configure() {
        this.state = "configured";
      }
      decode(chunk) {
        this._pending.push(chunk);
        this.decodeQueueSize = this._pending.length;
        if (this.decodeQueueSize >= 16) {
          setTimeout(() => {
            if (this.state === "closed") return;
            const batch = this._pending.splice(0, 8);
            this.decodeQueueSize = this._pending.length;
            for (let i = 0; i < batch.length; i++) {
              this._output({
                format: "f32-planar",
                sampleRate: 48000,
                numberOfFrames: 48000,
                numberOfChannels: 1,
                copyTo(dest) {
                  dest.set(oneSecondPlane);
                },
                close() {},
              });
            }
            this.ondequeue?.();
          }, 0);
        }
      }
      async flush() {
        flushCalls++;
        while (this._pending.length > 0) {
          this._pending.shift();
          this.decodeQueueSize = this._pending.length;
          this._output({
            format: "f32-planar",
            sampleRate: 48000,
            numberOfFrames: 48000,
            numberOfChannels: 1,
            copyTo(dest) {
              dest.set(oneSecondPlane);
            },
            close() {},
          });
        }
      }
      close() {
        restoredHandler = this.ondequeue;
        this.state = "closed";
      }
    }

    const chunks = [];
    for await (const chunk of runStreamingDecode(virtualMp3, {
      AudioDecoderCtor: OnDequeueDecoder,
      EncodedAudioChunkCtor: MockEncodedAudioChunk,
    })) {
      chunks.push(chunk);
    }

    assert.equal(chunks.length, estimateChunkCount(frameCount));
    assert.equal(flushCalls, 1, "flush() must only be called once at end-of-stream");
    assert.ok(priorCalls >= 1, "existing ondequeue handler should be preserved");
    assert.equal(restoredHandler, initialHandler, "ondequeue handler must be restored");
  }

  // 3. Fallback mock without addEventListener or ondequeue (wakes via output callback / event loop)
  {
    let flushCalls = 0;

    class MinimalQueueDecoder {
      static async isConfigSupported() {
        return { supported: true };
      }
      constructor({ output }) {
        this._output = output;
        this._pending = [];
        this.state = "unconfigured";
        this.decodeQueueSize = 0;
      }
      configure() {
        this.state = "configured";
      }
      decode(chunk) {
        this._pending.push(chunk);
        this.decodeQueueSize = this._pending.length;
        if (this.decodeQueueSize >= 16) {
          setTimeout(() => {
            if (this.state === "closed") return;
            const batch = this._pending.splice(0, 8);
            this.decodeQueueSize = this._pending.length;
            for (let i = 0; i < batch.length; i++) {
              this._output({
                format: "f32-planar",
                sampleRate: 48000,
                numberOfFrames: 48000,
                numberOfChannels: 1,
                copyTo(dest) {
                  dest.set(oneSecondPlane);
                },
                close() {},
              });
            }
          }, 0);
        }
      }
      async flush() {
        flushCalls++;
        while (this._pending.length > 0) {
          this._pending.shift();
          this.decodeQueueSize = this._pending.length;
          this._output({
            format: "f32-planar",
            sampleRate: 48000,
            numberOfFrames: 48000,
            numberOfChannels: 1,
            copyTo(dest) {
              dest.set(oneSecondPlane);
            },
            close() {},
          });
        }
      }
      close() {
        this.state = "closed";
      }
    }

    const chunks = [];
    for await (const chunk of runStreamingDecode(virtualMp3, {
      AudioDecoderCtor: MinimalQueueDecoder,
      EncodedAudioChunkCtor: MockEncodedAudioChunk,
    })) {
      chunks.push(chunk);
    }

    assert.equal(chunks.length, estimateChunkCount(frameCount));
    assert.equal(flushCalls, 1, "flush() must only be called once at end-of-stream");
  }
});

test("pre-chunk-0 WebCodecs flush AbortError wraps as WebCodecsUnsupportedError and falls back to Web Audio", async () => {
  const frameBytes = buildMp3CbrFrame(9, 1);
  const fullMp3 = new Uint8Array(frameBytes.length * 10);
  for (let i = 0; i < 10; i++) {
    fullMp3.set(frameBytes, i * frameBytes.length);
  }
  const virtualMp3 = {
    ...createVirtualSliceFile({
      name: "pre-chunk0-fail.mp3",
      type: "audio/mpeg",
      size: fullMp3.length,
      readRange(start, end) {
        return fullMp3.subarray(start, end);
      },
    }),
    async arrayBuffer() {
      return fullMp3.buffer.slice(0);
    },
  };

  class MockEncodedAudioChunk {
    constructor(init) {
      this.init = init;
    }
  }

  // Case A: error callback fires with EncodingError and flush() rejects with AbortError
  class ErrorThenFlushAbortDecoder {
    static async isConfigSupported() {
      return { supported: true };
    }
    constructor({ error }) {
      this._error = error;
      this.state = "unconfigured";
      this.decodeQueueSize = 0;
    }
    configure() {
      this.state = "configured";
    }
    decode() {}
    async flush() {
      this._error(new DOMException("Invalid AAC/MP3 frame", "EncodingError"));
      this.state = "closed";
      throw new DOMException("The request was aborted", "AbortError");
    }
    close() {
      this.state = "closed";
    }
  }

  const controllerA = new AbortController();
  await assert.rejects(
    async () => {
      const iter = runStreamingDecode(virtualMp3, {
        signal: controllerA.signal,
        AudioDecoderCtor: ErrorThenFlushAbortDecoder,
        EncodedAudioChunkCtor: MockEncodedAudioChunk,
      });
      await iter.next();
    },
    (err) => {
      assert.ok(err instanceof WebCodecsUnsupportedError);
      assert.match(err.message, /Invalid AAC\/MP3 frame/);
      return true;
    },
  );

  // Case B: flush() rejects with AbortError before error callback fires while signal.aborted is false
  class BareFlushAbortDecoder {
    static async isConfigSupported() {
      return { supported: true };
    }
    constructor() {
      this.state = "unconfigured";
      this.decodeQueueSize = 0;
    }
    configure() {
      this.state = "configured";
    }
    decode() {}
    async flush() {
      this.state = "closed";
      throw new DOMException("The request was aborted", "AbortError");
    }
    close() {
      this.state = "closed";
    }
  }

  const controllerB = new AbortController();
  await assert.rejects(
    async () => {
      const iter = runStreamingDecode(virtualMp3, {
        signal: controllerB.signal,
        AudioDecoderCtor: BareFlushAbortDecoder,
        EncodedAudioChunkCtor: MockEncodedAudioChunk,
      });
      await iter.next();
    },
    (err) => {
      assert.ok(err instanceof WebCodecsUnsupportedError);
      return true;
    },
  );

  // Verify openMediaChunkStream + runChunkedMediaImport fall back to Web Audio instead of cancelling
  let webAudioFallbackUsed = false;
  const fallbackSamples = new Float32Array(16000 * 2);
  fallbackSamples.fill(0.1);
  class MockFallbackAudioContext {
    constructor() {
      this.sampleRate = 16000;
    }
    async decodeAudioData() {
      webAudioFallbackUsed = true;
      return {
        duration: 2,
        sampleRate: 16000,
        numberOfChannels: 1,
        length: fallbackSamples.length,
        getChannelData() {
          return fallbackSamples;
        },
      };
    }
    async close() {}
  }
  class MockFallbackOfflineAudioContext {
    constructor() {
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
      return {
        getChannelData() {
          return fallbackSamples;
        },
      };
    }
  }

  const controllerImport = new AbortController();
  const transcribed = [];
  const result = await runChunkedMediaImport({
    file: virtualMp3,
    signal: controllerImport.signal,
    onProgress: () => {},
    openStream: (file, streamOptions) =>
      openMediaChunkStream(file, {
        ...streamOptions,
        useWorker: false,
        disableHtmlAudioFallback: true,
        AudioDecoderCtor: ErrorThenFlushAbortDecoder,
        EncodedAudioChunkCtor: MockEncodedAudioChunk,
        AudioContextCtor: MockFallbackAudioContext,
        OfflineAudioContextCtor: MockFallbackOfflineAudioContext,
      }),
    transcribeChunk: async () => "Fallback decoded lecture text.",
    setup: async () => ({
      classroomId: "cls-fallback-ok",
      transcribeConfig: { chunkModel: "gemini-2.5-flash" },
      onChunkTranscript: async ({ text }) => {
        transcribed.push(text);
      },
      hasImportedSegments: () => transcribed.length > 0,
      getCounts: () => ({
        savedSegments: transcribed.length,
        queuedSegments: 0,
        failedTranslations: 0,
        transcribedSegments: transcribed.length,
      }),
      isPartial: () => false,
      finishTranslation: async () => {},
      drainSaves: async () => {},
      disposeTranslator: () => {},
    }),
  });

  assert.equal(webAudioFallbackUsed, true, "expected Web Audio fallback to run");
  assert.equal(result.phase, "completed");
  assert.equal(result.cancelled, false);
  assert.equal(result.savedSegments, 1);
});

test("post-chunk-0 WebCodecs failure and non-aborted AbortError report error instead of silent cancellation", async () => {
  const frameBytes = buildMp3CbrFrame(9, 1);
  const virtualMp3 = createVirtualSliceFile({
    name: "post-chunk0-fail.mp3",
    type: "audio/mpeg",
    size: frameBytes.length * 22,
    readRange(start, end) {
      const out = new Uint8Array(end - start);
      for (let i = 0; i < out.length; i++) {
        out[i] = frameBytes[(start + i) % frameBytes.length];
      }
      return out;
    },
  });

  const oneSecondPlane = new Float32Array(48000);
  oneSecondPlane.fill(0.1);

  class MockEncodedAudioChunk {
    constructor(init) {
      this.init = init;
    }
  }

  // Case A: error callback fires after chunk 0 emitted, and flush() rejects with AbortError
  class PostChunkErrorDecoder {
    static async isConfigSupported() {
      return { supported: true };
    }
    constructor({ output, error }) {
      this._output = output;
      this._error = error;
      this._count = 0;
      this.state = "unconfigured";
      this.decodeQueueSize = 0;
    }
    configure() {
      this.state = "configured";
    }
    decode() {
      this._count++;
      if (this._count <= 19) {
        this._output({
          format: "f32-planar",
          sampleRate: 48000,
          numberOfFrames: 48000,
          numberOfChannels: 1,
          copyTo(dest) {
            dest.set(oneSecondPlane);
          },
          close() {},
        });
      }
    }
    async flush() {
      this._error(new DOMException("Corrupt packet mid-stream", "EncodingError"));
      this.state = "closed";
      throw new DOMException("The request was aborted", "AbortError");
    }
    close() {
      this.state = "closed";
    }
  }

  {
    const controller = new AbortController();
    let onErrorCalled = false;
    let onAbortCalled = false;
    const saved = [];

    await assert.rejects(
      () =>
        runChunkedMediaImport({
          file: virtualMp3,
          signal: controller.signal,
          onProgress: () => {},
          openStream: (file, streamOptions) =>
            openMediaChunkStream(file, {
              ...streamOptions,
              useWorker: false,
              disableHtmlAudioFallback: true,
              AudioDecoderCtor: PostChunkErrorDecoder,
              EncodedAudioChunkCtor: MockEncodedAudioChunk,
            }),
          transcribeChunk: async () => "Chunk 0 transcript.",
          setup: async () => ({
            classroomId: "cls-post-err",
            transcribeConfig: { chunkModel: "gemini-2.5-flash" },
            onChunkTranscript: async ({ text }) => {
              saved.push(text);
            },
            hasImportedSegments: () => saved.length > 0,
            getCounts: () => ({
              savedSegments: saved.length,
              queuedSegments: 0,
              failedTranslations: 0,
              transcribedSegments: saved.length,
            }),
            isPartial: () => false,
            finishTranslation: async () => {},
            drainSaves: async () => {},
            disposeTranslator: () => {},
            onAbortProgress: () => {
              onAbortCalled = true;
            },
            onError: ({ error }) => {
              onErrorCalled = true;
              assert.match(String(error?.message || ""), /Corrupt packet mid-stream/);
            },
          }),
        }),
      (err) => {
        assert.notEqual(err.name, "AbortError");
        assert.match(err.message, /Corrupt packet mid-stream/);
        return true;
      },
    );

    assert.equal(onErrorCalled, true, "onError must be invoked for post-chunk-0 decoder failure");
    assert.equal(onAbortCalled, false, "onAbortProgress must not be invoked when signal.aborted is false");
  }

  // Case B: bare flush() AbortError after chunk 0 emitted without error callback
  class PostChunkBareAbortDecoder {
    static async isConfigSupported() {
      return { supported: true };
    }
    constructor({ output }) {
      this._output = output;
      this._count = 0;
      this.state = "unconfigured";
      this.decodeQueueSize = 0;
    }
    configure() {
      this.state = "configured";
    }
    decode() {
      this._count++;
      if (this._count <= 19) {
        this._output({
          format: "f32-planar",
          sampleRate: 48000,
          numberOfFrames: 48000,
          numberOfChannels: 1,
          copyTo(dest) {
            dest.set(oneSecondPlane);
          },
          close() {},
        });
      }
    }
    async flush() {
      this.state = "closed";
      throw new DOMException("Decoder closed mid-flush", "AbortError");
    }
    close() {
      this.state = "closed";
    }
  }

  {
    const controller = new AbortController();
    const emitted = [];
    await assert.rejects(
      async () => {
        for await (const chunk of runStreamingDecode(virtualMp3, {
          signal: controller.signal,
          AudioDecoderCtor: PostChunkBareAbortDecoder,
          EncodedAudioChunkCtor: MockEncodedAudioChunk,
        })) {
          emitted.push(chunk);
        }
      },
      (err) => {
        assert.equal(err.name, "Error", "non-aborted post-chunk-0 AbortError must be wrapped as Error");
        assert.match(err.message, /Decoder closed mid-flush/);
        return true;
      },
    );
    assert.equal(emitted.length, 1);
  }

  // Case C: transcribeMediaChunks requires signal.aborted when signal is provided, but still cancels when no signal is provided
  {
    const dummyChunks = [
      { pcm: new Uint8Array(3200), offsetMs: 0, hasOverlap: false },
    ];
    const unAborted = new AbortController();
    await assert.rejects(
      () =>
        transcribeMediaChunks({
          chunks: dummyChunks,
          sampleRate: 16000,
          signal: unAborted.signal,
          transcribe: async () => {
            throw new DOMException("Spurious abort", "AbortError");
          },
        }),
      (err) => err?.name === "AbortError",
    );

    const noSignalResult = await transcribeMediaChunks({
      chunks: dummyChunks,
      sampleRate: 16000,
      transcribe: async () => {
        throw new DOMException("No-signal abort", "AbortError");
      },
    });
    assert.equal(noSignalResult.cancelled, true);
  }
});

test("genuine AbortController.abort() cancels dequeue backpressure wait and runChunkedMediaImport cleanly", async () => {
  const frameBytes = buildMp3CbrFrame(9, 1);
  const virtualMp3 = createVirtualSliceFile({
    name: "abort-during-dequeue.mp3",
    type: "audio/mpeg",
    size: frameBytes.length * 40,
    readRange(start, end) {
      const out = new Uint8Array(end - start);
      for (let i = 0; i < out.length; i++) {
        out[i] = frameBytes[(start + i) % frameBytes.length];
      }
      return out;
    },
  });

  class MockEncodedAudioChunk {
    constructor(init) {
      this.init = init;
    }
  }

  const oneSecondPlane = new Float32Array(48000);
  oneSecondPlane.fill(0.05);

  let decoderClosed = false;
  let flushCalls = 0;
  const controller = new AbortController();

  class StalledQueueDecoder {
    static async isConfigSupported() {
      return { supported: true };
    }
    constructor({ output }) {
      this._output = output;
      this._decoded = 0;
      this.state = "unconfigured";
      this.decodeQueueSize = 0;
    }
    addEventListener() {}
    removeEventListener() {}
    configure() {
      this.state = "configured";
    }
    decode() {
      this._decoded++;
      // Emit chunk 0 (19 frames) so setup() creates a session, then stall on dequeue backpressure.
      if (this._decoded <= 19) {
        this._output({
          format: "f32-planar",
          sampleRate: 48000,
          numberOfFrames: 48000,
          numberOfChannels: 1,
          copyTo(dest) {
            dest.set(oneSecondPlane);
          },
          close() {},
        });
        return;
      }
      this.decodeQueueSize++;
      if (this.decodeQueueSize === 16) {
        setTimeout(() => controller.abort(), 5);
      }
    }
    async flush() {
      flushCalls++;
    }
    close() {
      this.state = "closed";
      decoderClosed = true;
    }
  }

  const progressPhases = [];
  let finalized = false;

  const result = await runChunkedMediaImport({
    file: virtualMp3,
    signal: controller.signal,
    onProgress: (ev) => {
      progressPhases.push(ev.phase);
    },
    openStream: (file, streamOptions) =>
      openMediaChunkStream(file, {
        ...streamOptions,
        useWorker: false,
        disableHtmlAudioFallback: true,
        AudioDecoderCtor: StalledQueueDecoder,
        EncodedAudioChunkCtor: MockEncodedAudioChunk,
      }),
    transcribeChunk: async () => "Chunk 0 before abort.",
    setup: async () => ({
      classroomId: "cls-genuine-abort",
      transcribeConfig: { chunkModel: "gemini-2.5-flash" },
      onChunkTranscript: async () => {},
      hasImportedSegments: () => false,
      getCounts: () => ({
        savedSegments: 0,
        queuedSegments: 0,
        failedTranslations: 0,
        transcribedSegments: 0,
      }),
      isPartial: () => false,
      finishTranslation: async () => {},
      drainSaves: async () => {},
      finalizePendingSaves: async () => {
        finalized = true;
      },
      disposeTranslator: () => {},
    }),
  });

  assert.equal(decoderClosed, true, "decoder must close when aborted during dequeue wait");
  assert.equal(flushCalls, 0, "flush() must not be called when aborted mid-stream");
  assert.equal(finalized, true, "finalizePendingSaves must run on genuine cancellation");
  assert.equal(progressPhases.at(-1), "cancelled", "final progress phase must be cancelled");
  assert.equal(result.phase, "cancelled");
  assert.equal(result.cancelled, true);
});

test("ImportMediaDialog helpers handle missing translation keys, cancelling state, mid-run error recovery, and destination toggle visibility", async () => {
  const source = await readFile(
    new URL("../components/import-media-dialog.tsx", import.meta.url),
    "utf8",
  );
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
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
      jsx: ts.JsxEmit.Preserve,
    },
  }).outputText;
  const helpersOnly = compiled
    .slice(0, compiled.indexOf("export function ImportMediaDialog"))
    .replaceAll('from "react"', "from " + JSON.stringify(noopStub))
    .replaceAll('from "lucide-react"', "from " + JSON.stringify(noopStub))
    .replaceAll('from "@/components/ui/dialog"', "from " + JSON.stringify(noopStub))
    .replaceAll('from "@/lib/classroom-types"', "from " + JSON.stringify(noopStub))
    .replaceAll('from "@/lib/classroom-client"', "from " + JSON.stringify(noopStub))
    .replaceAll(
      'from "@/lib/media-import"',
      "from " + JSON.stringify(compiledMediaImportUrl),
    );

  const {
    buildPartialRecoveryHint,
    missingKeysNotice,
    progressStatusCopy,
    resolvePartialRecovery,
    shouldShowDestinationToggle,
  } = await import(asModule(helpersOnly));

  // Missing keys preflight copy
  assert.equal(missingKeysNotice(null), null);
  assert.equal(missingKeysNotice({ gemini: false, translation: false }), null);

  const missingTranslation = missingKeysNotice({
    gemini: false,
    translation: true,
  });
  assert.ok(missingTranslation);
  assert.match(missingTranslation.banner, /翻译 API Key/);
  assert.doesNotMatch(missingTranslation.banner, /Gemini/);
  assert.match(missingTranslation.startError, /翻译 API Key/);

  const missingGemini = missingKeysNotice({
    gemini: true,
    translation: false,
  });
  assert.ok(missingGemini);
  assert.match(missingGemini.banner, /Gemini API Key/);
  assert.doesNotMatch(missingGemini.banner, /翻译 API Key/);

  const missingBoth = missingKeysNotice({ gemini: true, translation: true });
  assert.ok(missingBoth);
  assert.match(missingBoth.banner, /Gemini API Key/);
  assert.match(missingBoth.banner, /翻译 API Key/);

  // Pending cancelling copy during active phases
  for (const phase of ["decoding", "transcribing", "translating"]) {
    const copy = progressStatusCopy(
      {
        phase,
        completedChunks: 1,
        currentChunk: 2,
        totalChunks: 4,
        savedSegments: 2,
        queuedSegments: 0,
        failedTranslations: 0,
        transcribedSegments: 2,
      },
      true,
    );
    assert.match(copy, /正在取消导入/);
  }
  // Once settled to cancelled/error, cancelling flag does not override terminal status copy
  assert.match(
    progressStatusCopy(
      {
        phase: "error",
        completedChunks: 2,
        currentChunk: 3,
        totalChunks: 4,
        savedSegments: 5,
        queuedSegments: 0,
        failedTranslations: 0,
        transcribedSegments: 5,
      },
      true,
    ),
    /导入中断 · 已确认保存 5 段/,
  );

  // Mid-run error recovery when lastResult is null
  const errorWithSaved = resolvePartialRecovery(
    {
      phase: "error",
      completedChunks: 3,
      currentChunk: 4,
      totalChunks: 6,
      classroomId: "cls-partial-err",
      savedSegments: 18,
      queuedSegments: 2,
      failedTranslations: 0,
      transcribedSegments: 20,
    },
    null,
  );
  assert.deepEqual(errorWithSaved, {
    classroomId: "cls-partial-err",
    savedSegments: 18,
    queuedSegments: 2,
  });

  // Error with queued-only segments is also recoverable
  const errorWithQueuedOnly = resolvePartialRecovery(
    {
      phase: "error",
      completedChunks: 1,
      currentChunk: 2,
      totalChunks: 4,
      classroomId: "cls-queued-err",
      savedSegments: 0,
      queuedSegments: 3,
      failedTranslations: 0,
      transcribedSegments: 3,
    },
    null,
  );
  assert.deepEqual(errorWithQueuedOnly, {
    classroomId: "cls-queued-err",
    savedSegments: 0,
    queuedSegments: 3,
  });

  // Error with no saved or queued segments yields null
  assert.equal(
    resolvePartialRecovery(
      {
        phase: "error",
        completedChunks: 0,
        currentChunk: 1,
        totalChunks: 4,
        classroomId: "cls-empty-err",
        savedSegments: 0,
        queuedSegments: 0,
        failedTranslations: 0,
        transcribedSegments: 0,
      },
      null,
    ),
    null,
  );

  // Cancelled recovery uses lastResult when available
  assert.deepEqual(
    resolvePartialRecovery(
      {
        phase: "cancelled",
        completedChunks: 1,
        currentChunk: 2,
        totalChunks: 4,
        classroomId: undefined,
        savedSegments: 0,
        queuedSegments: 0,
        failedTranslations: 0,
        transcribedSegments: 0,
      },
      {
        classroomId: "cls-cancel-1",
        phase: "cancelled",
        savedSegments: 4,
        queuedSegments: 1,
        failedTranslations: 0,
        transcribedSegments: 5,
        cancelled: true,
      },
    ),
    {
      classroomId: "cls-cancel-1",
      savedSegments: 4,
      queuedSegments: 1,
    },
  );

  // Partial recovery hint separates saved vs queued states without double-counting
  const overlapHint = buildPartialRecoveryHint(
    { classroomId: "cls-overlap", savedSegments: 1, queuedSegments: 1 },
    "error",
    "new",
  );
  assert.match(overlapHint, /已确认保存 1 段/);
  assert.match(overlapHint, /待同步 1 段/);
  assert.doesNotMatch(overlapHint, /2\s*段/);
  assert.match(overlapHint, /重新导入（新建课堂）/);

  const savedOnlyHint = buildPartialRecoveryHint(
    { classroomId: "cls-saved", savedSegments: 2, queuedSegments: 0 },
    "error",
    "current",
  );
  assert.match(savedOnlyHint, /已确认保存 2 段内容/);
  assert.doesNotMatch(savedOnlyHint, /待同步/);
  assert.doesNotMatch(savedOnlyHint, /新建课堂/);

  const queuedOnlyHint = buildPartialRecoveryHint(
    { classroomId: "cls-queued", savedSegments: 0, queuedSegments: 3 },
    "error",
    "new",
  );
  assert.match(queuedOnlyHint, /已暂存待同步 3 段内容/);
  assert.doesNotMatch(queuedOnlyHint, /已确认保存/);

  assert.equal(
    buildPartialRecoveryHint(
      { classroomId: "cls-cancel", savedSegments: 1, queuedSegments: 1 },
      "cancelled",
      "new",
    ),
    "",
  );
  assert.equal(buildPartialRecoveryHint(null, "error", "new"), "");

  // Destination toggle visibility
  assert.equal(shouldShowDestinationToggle(false, undefined), false);
  assert.equal(shouldShowDestinationToggle(false, ""), false);
  assert.equal(
    shouldShowDestinationToggle(false, "当前页面没有可追加的活跃课堂"),
    true,
  );
  assert.equal(shouldShowDestinationToggle(true, undefined), true);
});

test("two-chunk records import with chunk 1 saved, translation journaled, and chunk 2 terminally rejected does not double-count retained segments", async () => {
  const { runRecordsMediaImport, createSegmentJournal } =
    await loadRecordsMediaImport();
  const source = await readFile(
    new URL("../components/import-media-dialog.tsx", import.meta.url),
    "utf8",
  );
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
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
      jsx: ts.JsxEmit.Preserve,
    },
  }).outputText;
  const helpersOnly = compiled
    .slice(0, compiled.indexOf("export function ImportMediaDialog"))
    .replaceAll('from "react"', "from " + JSON.stringify(noopStub))
    .replaceAll('from "lucide-react"', "from " + JSON.stringify(noopStub))
    .replaceAll('from "@/components/ui/dialog"', "from " + JSON.stringify(noopStub))
    .replaceAll('from "@/lib/classroom-types"', "from " + JSON.stringify(noopStub))
    .replaceAll('from "@/lib/classroom-client"', "from " + JSON.stringify(noopStub))
    .replaceAll(
      'from "@/lib/media-import"',
      "from " + JSON.stringify(compiledMediaImportUrl),
    );
  const { buildPartialRecoveryHint, resolvePartialRecovery } = await import(
    asModule(helpersOnly)
  );

  const origFetch = globalThis.fetch;
  // 22s WAV -> 2 chunks (0..18s, 17..22s)
  const wavBytes = buildWavBytes({
    sampleRate: 16000,
    channels: 1,
    durationSeconds: 22,
  });
  const wavFile = createVirtualSliceFile({
    name: "two-chunk-overlap.wav",
    type: "audio/wav",
    size: wavBytes.length,
    readRange: (start, end) => wavBytes.subarray(start, end),
  });
  const journal = createSegmentJournal(null);

  let transcribeCount = 0;
  let segmentPostCount = 0;
  let resolveTranslationSavedAttempt;
  const translationSaveAttempted = new Promise((resolve) => {
    resolveTranslationSavedAttempt = resolve;
  });
  const progressEvents = [];

  try {
    globalThis.fetch = async (url, init) => {
      const reqPath = String(url);
      if (reqPath === "/api/classrooms" && init?.method === "POST") {
        return new Response(
          JSON.stringify({ id: "cls-two-chunk-overlap", title: "Overlap Test" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (reqPath === "/api/gemini/transcribe") {
        transcribeCount += 1;
        if (transcribeCount === 1) {
          return new Response(
            JSON.stringify({ text: "Chunk one spoken text." }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        // Wait until chunk 1's English save succeeded and its translated version
        // has been journaled and failed to flush transiently before rejecting chunk 2.
        await translationSaveAttempted;
        return new Response(
          JSON.stringify({ error: "Chunk two rejected by provider." }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }
      if (reqPath === "/api/translate") {
        return new Response(
          JSON.stringify({ translation: "第一段中文译文。" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (reqPath.endsWith("/segments") && init?.method === "POST") {
        segmentPostCount += 1;
        const body = JSON.parse(init.body);
        if (segmentPostCount === 1 && !body.segments[0]?.chinese) {
          // Chunk 1 English segment saves successfully -> acknowledgedIds has seg1
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        // Translation update save fails transiently -> remains journaled in recoverablePendingIds
        resolveTranslationSavedAttempt();
        return new Response(
          JSON.stringify({ error: "Temporary save outage" }),
          { status: 503, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    await assert.rejects(
      () =>
        runRecordsMediaImport({
          file: wavFile,
          title: "Overlap Test",
          settings: baseImportSettings,
          signal: new AbortController().signal,
          journal,
          saveRetry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1 },
          onProgress: (event) => progressEvents.push(event),
        }),
      /Chunk two rejected by provider/,
    );

    const errorEvent = [...progressEvents]
      .reverse()
      .find((event) => event.phase === "error");
    assert.ok(errorEvent, "expected terminal error progress event");
    assert.equal(errorEvent.classroomId, "cls-two-chunk-overlap");
    assert.equal(errorEvent.savedSegments, 1);
    assert.equal(errorEvent.queuedSegments, 1);
    assert.equal(errorEvent.transcribedSegments, 1);

    const partialRecovery = resolvePartialRecovery(errorEvent, null);
    assert.deepEqual(partialRecovery, {
      classroomId: "cls-two-chunk-overlap",
      savedSegments: 1,
      queuedSegments: 1,
    });

    const hint = buildPartialRecoveryHint(
      partialRecovery,
      errorEvent.phase,
      "new",
    );
    assert.match(hint, /已确认保存 1 段/);
    assert.match(hint, /待同步 1 段/);
    assert.doesNotMatch(hint, /已保留\s*2\s*段/);
    assert.doesNotMatch(hint, /2\s*段/);
  } finally {
    globalThis.fetch = origFetch;
    journal.close();
  }
});

test("runRecordsMediaImport honors explicit retainLocalAudio opt-in and persists measured durationMs only when enabled", async () => {
  const { runRecordsMediaImport, createSegmentJournal } =
    await loadRecordsMediaImport();
  const origFetch = globalThis.fetch;
  const env = createFakeAudioEnv(4);
  const journal = createSegmentJournal(null);
  const savedBlobs = [];
  const updatedDurations = [];
  const mockAudioStore = {
    async appendLiveChunk() {
      return { ok: true, totalBytes: 0, chunkIndex: 0 };
    },
    async saveMediaBlob(input) {
      savedBlobs.push(input);
      return {
        ok: true,
        totalBytes: input.blob.size,
        chunkIndex: 0,
        sessionIndex: 0,
      };
    },
    async updateSessionDuration(classroomId, sessionIndex, durationMs) {
      updatedDurations.push({ classroomId, sessionIndex, durationMs });
    },
    async getAudioMetadata() {
      return null;
    },
    async getClassroomAudio() {
      return null;
    },
    async deleteClassroomAudio() {},
    close() {},
  };

  try {
    let classroomSeq = 0;
    globalThis.fetch = async (url, init) => {
      const path = String(url);
      if (path === "/api/classrooms" && init?.method === "POST") {
        classroomSeq++;
        return new Response(
          JSON.stringify({ id: `cls-retain-${classroomSeq}`, title: "Retain Test" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/gemini/transcribe") {
        return new Response(
          JSON.stringify({ text: "Retention check segment." }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/translate") {
        return new Response(
          JSON.stringify({ translation: "保留策略校验片段。" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    // 1. Default / opt-out (retainLocalAudio: false) must not write to audioStore
    const optOutResult = await runRecordsMediaImport({
      file: env.file,
      title: "Opt-Out Import",
      settings: { ...baseImportSettings, retainLocalAudio: false },
      retainLocalAudio: false,
      signal: new AbortController().signal,
      onProgress: () => {},
      journal,
      audioStore: mockAudioStore,
    });
    assert.equal(optOutResult.phase, "completed");
    assert.equal(savedBlobs.length, 0);

    // 2. Explicit opt-in (retainLocalAudio: true) persists blob with measured durationMs
    const optInResult = await runRecordsMediaImport({
      file: env.file,
      title: "Opt-In Import",
      settings: { ...baseImportSettings, retainLocalAudio: false },
      retainLocalAudio: true,
      signal: new AbortController().signal,
      onProgress: () => {},
      journal,
      audioStore: mockAudioStore,
    });
    assert.equal(optInResult.phase, "completed");
    assert.equal(savedBlobs.length, 1);
    assert.equal(savedBlobs[0].classroomId, "cls-retain-2");
    assert.ok(
      savedBlobs[0].durationMs > 0 ||
        updatedDurations.some((u) => u.classroomId === "cls-retain-2" && u.durationMs > 0),
      "expected measured durationMs to be persisted for retained import",
    );
  } finally {
    journal.close();
    globalThis.fetch = origFetch;
    env.restore();
  }
});

test("Repro A: runRecordsMediaImport leaves zero zombie pending entries when version 2 is enqueued while version 1 putPending is delayed", async () => {
  const { runRecordsMediaImport, createSegmentJournal } =
    await loadRecordsMediaImport();
  const origFetch = globalThis.fetch;
  const env = createFakeAudioEnv(2);

  // Controllable in-memory IDBFactory that delays pending puts on demand
  const databases = new Map();
  const pendingDelays = [];
  const clone = (val) => structuredClone(val);
  const controllableIdb = {
    delayNext(storeName, op, promise) {
      pendingDelays.push({ storeName, op, promise });
    },
    open(name, version = 1) {
      const req = {
        result: null,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
      };
      queueMicrotask(() => {
        let state = databases.get(name);
        const needsUpgrade = !state || state.version < version;
        if (!state) {
          state = { version, stores: new Map() };
          databases.set(name, state);
        } else {
          state.version = version;
        }
        const db = {
          objectStoreNames: {
            contains: (storeName) => state.stores.has(storeName),
          },
          createObjectStore(storeName, opts = {}) {
            const storeState = {
              keyPath: opts.keyPath,
              rows: new Map(),
              indexes: new Map(),
            };
            state.stores.set(storeName, storeState);
            return {
              createIndex(indexName, keyPath) {
                storeState.indexes.set(indexName, keyPath);
              },
            };
          },
          transaction() {
            let pendingOps = 0;
            let settled = false;
            let finishScheduled = false;
            const scheduleFinishCheck = () => {
              if (finishScheduled || settled) return;
              finishScheduled = true;
              setTimeout(() => {
                finishScheduled = false;
                if (settled) return;
                if (pendingOps === 0) {
                  settled = true;
                  tx.oncomplete?.({ target: tx });
                } else {
                  scheduleFinishCheck();
                }
              }, 0);
            };
            const makeTxRequest = (storeName, op, run) => {
              pendingOps++;
              const r = {
                result: undefined,
                error: null,
                onsuccess: null,
                onerror: null,
              };
              const idx = pendingDelays.findIndex(
                (d) => d.storeName === storeName && d.op === op,
              );
              const delay =
                idx === -1 ? null : pendingDelays.splice(idx, 1)[0].promise;
              const execute = () => {
                try {
                  if (settled) return;
                  r.result = run();
                  r.onsuccess?.({ target: r });
                } finally {
                  pendingOps--;
                  scheduleFinishCheck();
                }
              };
              if (delay) {
                void delay.then(execute);
              } else {
                queueMicrotask(execute);
              }
              scheduleFinishCheck();
              return r;
            };
            const tx = {
              oncomplete: null,
              onerror: null,
              onabort: null,
              error: null,
              abort() {
                settled = true;
              },
              objectStore(targetName) {
                const s = state.stores.get(targetName);
                return {
                  put(value) {
                    const copy = clone(value);
                    return makeTxRequest(targetName, "put", () => {
                      s.rows.set(copy[s.keyPath], copy);
                      return copy[s.keyPath];
                    });
                  },
                  get(key) {
                    return makeTxRequest(targetName, "get", () => {
                      const found = s.rows.get(key);
                      return found ? clone(found) : undefined;
                    });
                  },
                  delete(key) {
                    return makeTxRequest(targetName, "delete", () => {
                      s.rows.delete(key);
                      return undefined;
                    });
                  },
                  getAll() {
                    return makeTxRequest(targetName, "getAll", () =>
                      [...s.rows.values()].map((r) => clone(r)),
                    );
                  },
                  index(indexName) {
                    const keyPath = s.indexes.get(indexName);
                    return {
                      getAll(query) {
                        return makeTxRequest(targetName, "index.getAll", () =>
                          [...s.rows.values()]
                            .filter(
                              (r) =>
                                query === undefined || r[keyPath] === query,
                            )
                            .map((r) => clone(r)),
                        );
                      },
                    };
                  },
                };
              },
            };
            scheduleFinishCheck();
            return tx;
          },
          close() {},
        };
        req.result = db;
        if (needsUpgrade) {
          req.onupgradeneeded?.({ target: req });
        }
        req.onsuccess?.({ target: req });
      });
      return req;
    },
  };

  let releaseV1Put;
  const v1PutGate = new Promise((resolve) => {
    releaseV1Put = resolve;
  });
  let releaseV2Put;
  const v2PutGate = new Promise((resolve) => {
    releaseV2Put = resolve;
  });
  controllableIdb.delayNext("pending", "put", v1PutGate);
  controllableIdb.delayNext("pending", "put", v2PutGate);

  const journal = createSegmentJournal(controllableIdb);
  try {
    let translateStarted = false;
    globalThis.fetch = async (url, init) => {
      const path = String(url);
      if (path === "/api/classrooms" && init?.method === "POST") {
        return new Response(
          JSON.stringify({ id: "cls-repro-a", title: "Repro A" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/gemini/transcribe") {
        return new Response(
          JSON.stringify({ text: "Rapid translation arrives during v1 write." }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/translate") {
        translateStarted = true;
        // Return translation immediately so v2 is enqueued while v1 putPending is still delayed
        setTimeout(() => {
          releaseV1Put();
          setTimeout(() => releaseV2Put(), 10);
        }, 5);
        return new Response(
          JSON.stringify({ translation: "快速译文在第一版写入期间到达。" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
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

    const result = await runRecordsMediaImport({
      file: env.file,
      title: "Repro A",
      settings: baseImportSettings,
      signal: new AbortController().signal,
      onProgress: () => {},
      journal,
    });

    assert.equal(translateStarted, true);
    assert.equal(result.phase, "completed");
    assert.equal(result.savedSegments, 1);
    assert.equal(result.queuedSegments, 0);
    assert.deepEqual(
      await journal.listAllPending(),
      [],
      "Repro A: completed media import must leave zero zombie pending entries in IndexedDB",
    );

    const reopened = createSegmentJournal(controllableIdb);
    assert.deepEqual(await reopened.listAllPending(), []);
    reopened.close();
  } finally {
    journal.close();
    globalThis.fetch = origFetch;
    env.restore();
  }
});

test("runRecordsMediaImport preserves retry budget across multi-segment split errors so healthy neighbors recover and bad segments quarantine", async () => {
  const { runRecordsMediaImport, createSegmentJournal } =
    await loadRecordsMediaImport();
  const origFetch = globalThis.fetch;
  // 291s produces 18 chunks (stride 17s): chunk 0 flushes first while chunks 1..17 enqueue into a 17-segment batch.
  const env = createFakeAudioEnv(291);
  const journal = createSegmentJournal(null);

  try {
    let chunkIdx = 0;
    let releaseFirstPost;
    const firstPostGate = new Promise((resolve) => {
      releaseFirstPost = resolve;
    });
    let saw17SegmentBatch = false;
    let injectedTransient503 = false;
    let firstPostHandled = false;
    const savedTexts = new Set();

    globalThis.fetch = async (url, init) => {
      const path = String(url);
      if (path === "/api/classrooms" && init?.method === "POST") {
        return new Response(
          JSON.stringify({ id: "cls-split-17", title: "Split 17 Batch" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/gemini/transcribe") {
        const idx = chunkIdx++;
        if (chunkIdx === 18) {
          // Release chunk 0's in-flight POST after all 17 remaining segments are transcribed.
          setTimeout(() => releaseFirstPost(), 0);
        }
        const text =
          idx === 17
            ? "Segment 18 bad payload."
            : idx === 15
              ? "Segment 16 healthy neighbor."
              : `Segment ${idx + 1} healthy text.`;
        return new Response(JSON.stringify({ text }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path === "/api/translate") {
        return new Response(JSON.stringify({ error: "translation disabled" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path === "/api/classrooms/cls-split-17/segments") {
        const payload = JSON.parse(init.body);
        const segs = payload.segments;
        if (!firstPostHandled && segs.length === 1 && segs[0].offset_ms === 0) {
          firstPostHandled = true;
          await firstPostGate;
          savedTexts.add(segs[0].english);
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (segs.length === 17) {
          saw17SegmentBatch = true;
        }
        if (segs.some((s) => s.english === "Segment 18 bad payload.")) {
          return new Response(
            JSON.stringify({ error: "invalid segment payload" }),
            {
              status: 422,
              headers: { "Content-Type": "application/json" },
            },
          );
        }
        if (
          !injectedTransient503 &&
          segs.some((s) => s.english === "Segment 16 healthy neighbor.")
        ) {
          injectedTransient503 = true;
          return new Response(JSON.stringify({ error: "transient 503" }), {
            status: 503,
            headers: { "Content-Type": "application/json" },
          });
        }
        for (const seg of segs) {
          savedTexts.add(seg.english);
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
      title: "Split 17 Batch",
      settings: baseImportSettings,
      signal: new AbortController().signal,
      onProgress: () => {},
      journal,
      saveRetry: {
        maxAttempts: 4,
        baseDelayMs: 2,
        maxDelayMs: 2,
        flushIntervalMs: 60_000,
      },
    });

    assert.equal(chunkIdx, 18, "expected all 18 chunks to be transcribed");
    assert.equal(saw17SegmentBatch, true, "expected a 17-segment batch POST");
    assert.equal(
      injectedTransient503,
      true,
      "expected transient 503 on healthy neighbor after split",
    );
    assert.equal(result.savedSegments, 17);
    assert.equal(result.queuedSegments, 0);
    assert.equal(result.unpersistedSegments, 1);
    assert.equal(result.transcribedSegments, 18);
    assert.equal(savedTexts.size, 17);
    assert.equal(savedTexts.has("Segment 16 healthy neighbor."), true);
    assert.equal(savedTexts.has("Segment 18 bad payload."), false);

    const pending = await journal.listAllPending();
    assert.deepEqual(
      pending,
      [],
      "no segments should remain stuck in journal.pending",
    );
    const quarantined = await journal.listAllQuarantined();
    assert.equal(quarantined.length, 1);
    assert.equal(quarantined[0].status, 422);
    assert.equal(quarantined[0].segment.english, "Segment 18 bad payload.");
  } finally {
    journal.close();
    globalThis.fetch = origFetch;
    env.restore();
  }
});

test("runRecordsMediaImport still enforces saveRetry.maxAttempts for persistent 503 and non-splittable 4xx on multi-segment batches", async () => {
  const { runRecordsMediaImport } = await loadRecordsMediaImport();
  const origFetch = globalThis.fetch;
  const origIndexedDB = Object.getOwnPropertyDescriptor(
    globalThis,
    "indexedDB",
  );
  // 55s produces 4 chunks (offsets 0, 17000, 34000, 51000).
  const env = createFakeAudioEnv(55);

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

    // 1. Multi-segment persistent 503 still increments attempts and stops at maxAttempts.
    {
      let chunkIdx = 0;
      let releaseFirstPost;
      const firstPostGate = new Promise((resolve) => {
        releaseFirstPost = resolve;
      });
      let firstPostHandled = false;
      let multiBatchPosts = 0;
      const attemptsByOffset = new Map();
      const saveRetry = {
        maxAttempts: 3,
        baseDelayMs: 2,
        maxDelayMs: 2,
        flushIntervalMs: 60_000,
      };

      globalThis.fetch = async (url, init) => {
        const path = String(url);
        if (path === "/api/classrooms" && init?.method === "POST") {
          return new Response(
            JSON.stringify({ id: "cls-multi-503", title: "Multi 503" }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (path === "/api/gemini/transcribe") {
          const idx = chunkIdx++;
          if (chunkIdx === 4) {
            setTimeout(() => releaseFirstPost(), 0);
          }
          return new Response(
            JSON.stringify({ text: `Multi 503 segment ${idx + 1}.` }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (path === "/api/translate") {
          return new Response(JSON.stringify({ error: "translation disabled" }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (path === "/api/classrooms/cls-multi-503/segments") {
          const payload = JSON.parse(init.body);
          const segs = payload.segments;
          if (!firstPostHandled && segs.length === 1 && segs[0].offset_ms === 0) {
            firstPostHandled = true;
            await firstPostGate;
          }
          if (segs.length > 1) {
            multiBatchPosts++;
          }
          for (const seg of segs) {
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
            file: env.file,
            title: "Multi 503",
            settings: baseImportSettings,
            signal: new AbortController().signal,
            onProgress: () => {},
            saveRetry,
          }),
        /offline|503/i,
      );

      assert.ok(multiBatchPosts >= 1, "expected multi-segment 503 POSTs");
      for (const [offset, count] of attemptsByOffset.entries()) {
        assert.equal(
          count,
          saveRetry.maxAttempts,
          `offset ${offset} should be attempted exactly maxAttempts=${saveRetry.maxAttempts} times`,
        );
      }
    }

    // 2. Multi-segment non-splittable 4xx (403) increments attempts, does not split, and stops without retrying.
    {
      let chunkIdx = 0;
      let releaseFirstPost;
      const firstPostGate = new Promise((resolve) => {
        releaseFirstPost = resolve;
      });
      let firstPostHandled = false;
      const postSizes = [];

      globalThis.fetch = async (url, init) => {
        const path = String(url);
        if (path === "/api/classrooms" && init?.method === "POST") {
          return new Response(
            JSON.stringify({ id: "cls-multi-403", title: "Multi 403" }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (path === "/api/gemini/transcribe") {
          const idx = chunkIdx++;
          if (chunkIdx === 4) {
            setTimeout(() => releaseFirstPost(), 0);
          }
          return new Response(
            JSON.stringify({ text: `Multi 403 segment ${idx + 1}.` }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (path === "/api/translate") {
          return new Response(JSON.stringify({ error: "translation disabled" }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (path === "/api/classrooms/cls-multi-403/segments") {
          const payload = JSON.parse(init.body);
          const segs = payload.segments;
          if (!firstPostHandled && segs.length === 1 && segs[0].offset_ms === 0) {
            firstPostHandled = true;
            await firstPostGate;
          }
          postSizes.push(segs.length);
          return new Response(JSON.stringify({ error: "forbidden" }), {
            status: 403,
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
            title: "Multi 403",
            settings: baseImportSettings,
            signal: new AbortController().signal,
            onProgress: () => {},
            saveRetry: {
              maxAttempts: 4,
              baseDelayMs: 2,
              maxDelayMs: 2,
              flushIntervalMs: 60_000,
            },
          }),
        /forbidden|403/i,
      );

      assert.deepEqual(
        postSizes,
        [1, 4],
        "expected initial held chunk 0 POST followed by a single non-split multi-segment 403 POST",
      );
    }
  } finally {
    if (origIndexedDB) {
      Object.defineProperty(globalThis, "indexedDB", origIndexedDB);
    } else {
      delete globalThis.indexedDB;
    }
    globalThis.fetch = origFetch;
    env.restore();
  }
});

test("openMp4Demuxer honors implicit base-data-offset from preceding video traf in video-first fMP4 (omit_tfhd_offset)", async () => {
  const { openMp4Demuxer } = await import(demuxerUrl);

  const makeTkhd = (trackId) => {
    const body = new Uint8Array(80);
    new DataView(body.buffer).setUint32(8, trackId, false);
    return makeFullBox("tkhd", 0, 3, body);
  };
  const makeMdhd = (timescale) => {
    const body = new Uint8Array(20);
    new DataView(body.buffer).setUint32(8, timescale, false);
    return makeFullBox("mdhd", 0, 0, body);
  };
  const makeHdlr = (handlerType) => {
    const body = new Uint8Array(20);
    body.set(new TextEncoder().encode(handlerType), 4);
    return makeFullBox("hdlr", 0, 0, body);
  };
  const makeTrex = (trackId, defaultDuration, defaultSize) => {
    const body = new Uint8Array(20);
    const v = new DataView(body.buffer);
    v.setUint32(0, trackId, false);
    v.setUint32(4, 1, false);
    v.setUint32(8, defaultDuration, false);
    v.setUint32(12, defaultSize, false);
    return makeFullBox("trex", 0, 0, body);
  };

  // Video track (track_ID = 1) precedes audio track (track_ID = 2)
  const videoStsdEntry = new Uint8Array(86);
  new DataView(videoStsdEntry.buffer).setUint32(0, videoStsdEntry.length, false);
  videoStsdEntry.set(new TextEncoder().encode("avc1"), 4);
  const videoTrak = makeBox(
    "trak",
    joinBytes(
      makeTkhd(1),
      makeBox(
        "mdia",
        joinBytes(
          makeMdhd(30000),
          makeHdlr("vide"),
          makeBox(
            "minf",
            makeBox(
              "stbl",
              joinBytes(
                makeFullBox("stsd", 0, 0, joinBytes(new Uint8Array([0, 0, 0, 1]), videoStsdEntry)),
                makeFullBox("stsz", 0, 0, new Uint8Array(8)),
              ),
            ),
          ),
        ),
      ),
    ),
  );

  const asc = new Uint8Array([0x11, 0x90]); // AAC-LC 48 kHz stereo
  const esdsPayload = new Uint8Array([
    0x03, 21, 0x00, 0x01, 0x00,
    0x04, 15, 0x40, 0x15, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0x05, 2, asc[0], asc[1],
  ]);
  const audioEntryBody = new Uint8Array(28);
  const aev = new DataView(audioEntryBody.buffer);
  aev.setUint16(16, 2, false);
  aev.setUint32(24, 48000 << 16, false);
  const mp4aEntry = makeBox(
    "mp4a",
    joinBytes(audioEntryBody, makeFullBox("esds", 0, 0, esdsPayload)),
  );
  const audioTrak = makeBox(
    "trak",
    joinBytes(
      makeTkhd(2),
      makeBox(
        "mdia",
        joinBytes(
          makeMdhd(48000),
          makeHdlr("soun"),
          makeBox(
            "minf",
            makeBox(
              "stbl",
              joinBytes(
                makeFullBox("stsd", 0, 0, joinBytes(new Uint8Array([0, 0, 0, 1]), mp4aEntry)),
                makeFullBox("stsz", 0, 0, new Uint8Array(8)),
              ),
            ),
          ),
        ),
      ),
    ),
  );

  const ftyp = makeBox("ftyp", new TextEncoder().encode("iso5\x00\x00\x02\x00iso5mp41"));
  const mvex = makeBox("mvex", joinBytes(makeTrex(1, 1000, 500), makeTrex(2, 1024, 0)));
  const moov = makeBox("moov", joinBytes(videoTrak, audioTrak, mvex));

  // Fragment 1: FFmpeg -movflags +empty_moov+omit_tfhd_offset+frag_keyframe layout
  // Video traf (track 1): tfhd flags 0x38 (no base-data-offset, no default-base-is-moof) -> implicit base = moofStart
  //   trun flags 0x201 (data-offset + sample-size): 2 video samples (1000 + 677 = 1677 bytes)
  // Audio traf (track 2): tfhd flags 0x38 (no base-data-offset, no default-base-is-moof) -> implicit base = prevTrafDataEnd
  //   trun flags 0x201 (data-offset = 0, sample-size): 3 audio packets immediately following video bytes in mdat
  const videoBytes1 = new Uint8Array(1677).fill(0xee);
  const audioPkt1 = new Uint8Array([0xa1, 0xa2, 0xa3, 0xa4, 0xa5]);
  const audioPkt2 = new Uint8Array([0xb1, 0xb2, 0xb3, 0xb4]);
  const audioPkt3 = new Uint8Array([0xc1, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6]);

  const buildTfhd0x38 = (trackId, defaultDur, defaultSize, defaultFlags = 0) => {
    const body = new Uint8Array(16);
    const v = new DataView(body.buffer);
    v.setUint32(0, trackId, false);
    v.setUint32(4, defaultDur, false);
    v.setUint32(8, defaultSize, false);
    v.setUint32(12, defaultFlags, false);
    return makeFullBox("tfhd", 0, 0x000038, body);
  };
  const buildTrunSizes = (dataOffset, sizes) => {
    const body = new Uint8Array(8 + sizes.length * 4);
    const v = new DataView(body.buffer);
    v.setUint32(0, sizes.length, false);
    v.setInt32(4, dataOffset, false);
    for (let i = 0; i < sizes.length; i++) {
      v.setUint32(8 + i * 4, sizes[i], false);
    }
    return makeFullBox("trun", 0, 0x000201, body);
  };

  const mfhd1 = makeFullBox("mfhd", 0, 0, new Uint8Array([0, 0, 0, 1]));
  const audioTfdt1 = makeFullBox("tfdt", 0, 0, new Uint8Array([0, 0, 0, 0]));
  const audioTraf1 = makeBox(
    "traf",
    joinBytes(
      buildTfhd0x38(2, 1024, 0),
      audioTfdt1,
      // FFmpeg emits data_offset = 0 on audio trun because implicit base is end of video traf!
      buildTrunSizes(0, [audioPkt1.length, audioPkt2.length, audioPkt3.length]),
    ),
  );
  const videoTfhd1 = buildTfhd0x38(1, 1000, 0);
  const videoTrunPlaceholder = buildTrunSizes(0, [1000, 677]);
  const moof1Size =
    8 +
    mfhd1.length +
    (8 + videoTfhd1.length + videoTrunPlaceholder.length) +
    audioTraf1.length;
  const videoTraf1 = makeBox(
    "traf",
    joinBytes(videoTfhd1, buildTrunSizes(moof1Size + 8, [1000, 677])),
  );
  const moof1 = makeBox("moof", joinBytes(mfhd1, videoTraf1, audioTraf1));
  assert.equal(moof1.length, moof1Size);
  const mdat1 = makeBox("mdat", joinBytes(videoBytes1, audioPkt1, audioPkt2, audioPkt3));

  // Fragment 2: Video traf relies on trex defaultSampleSize (500 bytes x 2 = 1000 bytes, no trun sample sizes),
  // followed by audio traf with default-base-is-moof (0x020000) and explicit moof-relative data_offset.
  const videoBytes2 = new Uint8Array(1000).fill(0xdd);
  const audioPkt4 = new Uint8Array([0xd1, 0xd2, 0xd3, 0xd4, 0xd5]);
  const mfhd2 = makeFullBox("mfhd", 0, 0, new Uint8Array([0, 0, 0, 2]));
  const videoTfhd2 = makeFullBox("tfhd", 0, 0x000000, new Uint8Array([0, 0, 0, 1])); // uses trex defaultSampleSize=500
  const videoTrun2Placeholder = makeFullBox("trun", 0, 0x000001, new Uint8Array([0, 0, 0, 2, 0, 0, 0, 0]));
  const audioTfhd2 = makeFullBox("tfhd", 0, 0x020008, new Uint8Array([0, 0, 0, 2, 0, 0, 4, 0])); // default-base-is-moof + defaultDur=1024
  const audioTrun2Placeholder = buildTrunSizes(0, [audioPkt4.length]);
  const moof2Size =
    8 +
    mfhd2.length +
    (8 + videoTfhd2.length + videoTrun2Placeholder.length) +
    (8 + audioTfhd2.length + audioTrun2Placeholder.length);
  const videoTrun2Body = new Uint8Array(8);
  new DataView(videoTrun2Body.buffer).setUint32(0, 2, false);
  new DataView(videoTrun2Body.buffer).setInt32(4, moof2Size + 8, false);
  const videoTraf2 = makeBox("traf", joinBytes(videoTfhd2, makeFullBox("trun", 0, 0x000001, videoTrun2Body)));
  const audioTraf2 = makeBox("traf", joinBytes(audioTfhd2, buildTrunSizes(moof2Size + 8 + videoBytes2.length, [audioPkt4.length])));
  const moof2 = makeBox("moof", joinBytes(mfhd2, videoTraf2, audioTraf2));
  assert.equal(moof2.length, moof2Size);
  const mdat2 = makeBox("mdat", joinBytes(videoBytes2, audioPkt4));

  const fmp4Bytes = joinBytes(ftyp, moov, moof1, mdat1, moof2, mdat2);
  const fmp4File = makeSliceableFile(fmp4Bytes, "video-first-omit-tfhd-offset.mp4", "video/mp4");

  const demuxer = await openMp4Demuxer(fmp4File);
  assert.ok(demuxer, "video-first fMP4 must open");
  assert.equal(demuxer.config.codec, "mp4a.40.2");

  const packets = [];
  for await (const pkt of demuxer.packets()) {
    packets.push(pkt);
  }
  assert.equal(packets.length, 4, "must extract all 4 audio packets across both fragments");
  assert.deepEqual(packets[0].data, audioPkt1, "packet 0 must come from mdat after video bytes, not moof header");
  assert.deepEqual(packets[1].data, audioPkt2);
  assert.deepEqual(packets[2].data, audioPkt3);
  assert.deepEqual(packets[3].data, audioPkt4, "default-base-is-moof traf must still resolve relative to moofStart");
});

test("openOggDemuxer decodes chained Opus/Ogg logical streams (2 x 51 packets) and rejects incompatible chaining", async () => {
  const { openOggDemuxer, scanContainerDecodedBounds } = await import(demuxerUrl);

  const makeOggPage = ({ headerType, granuleLo, granuleHi, serial, seq, segments, body }) => {
    const out = new Uint8Array(27 + segments.length + body.length);
    const v = new DataView(out.buffer);
    out.set(new TextEncoder().encode("OggS"), 0);
    out[4] = 0;
    out[5] = headerType;
    v.setUint32(6, granuleLo >>> 0, true);
    v.setUint32(10, granuleHi >>> 0, true);
    v.setUint32(14, serial >>> 0, true);
    v.setUint32(18, seq >>> 0, true);
    v.setUint32(22, 0, true);
    out[26] = segments.length;
    out.set(segments, 27);
    out.set(body, 27 + segments.length);
    return out;
  };

  const buildOneSecondOpusLogicalStream = (serial, channels, tagByte) => {
    const pages = [];
    const opusHead = new Uint8Array(19);
    opusHead.set(new TextEncoder().encode("OpusHead"), 0);
    opusHead[8] = 1;
    opusHead[9] = channels;
    new DataView(opusHead.buffer).setUint16(10, 312, true); // preSkip
    pages.push(
      makeOggPage({
        headerType: 0x02, // BOS
        granuleLo: 0,
        granuleHi: 0,
        serial,
        seq: 0,
        segments: [opusHead.length],
        body: opusHead,
      }),
    );

    const opusTags = new TextEncoder().encode("OpusTags\x04\x00\x00\x00test\x00\x00\x00\x00");
    pages.push(
      makeOggPage({
        headerType: 0x00,
        granuleLo: 0,
        granuleHi: 0,
        serial,
        seq: 1,
        segments: [opusTags.length],
        body: opusTags,
      }),
    );

    // 51 Opus 20ms packets (TOC 0xFC = CELT 48 kHz 20ms 1-frame) -> ~1.02s
    const totalPackets = 51;
    let seq = 2;
    for (let i = 0; i < totalPackets; i++) {
      const pkt = new Uint8Array([0xfc, tagByte, i & 0xff, 0x55]);
      const isLast = i === totalPackets - 1;
      pages.push(
        makeOggPage({
          headerType: isLast ? 0x04 : 0x00, // EOS on last page
          granuleLo: (i + 1) * 960,
          granuleHi: 0,
          serial,
          seq: seq++,
          segments: [pkt.length],
          body: pkt,
        }),
      );
    }
    return joinBytes(...pages);
  };

  // 1. Two consecutive 1-second Opus logical streams with different serials (51 + 51 = 102 packets)
  const stream1 = buildOneSecondOpusLogicalStream(0x11111111, 2, 0x01);
  const stream2 = buildOneSecondOpusLogicalStream(0x22222222, 2, 0x02);
  const chainedBytes = joinBytes(stream1, stream2);
  const chainedFile = makeSliceableFile(chainedBytes, "chained-2s.ogg", "audio/ogg");

  const probed = await probeMediaDuration(chainedFile, { disableHtmlAudioFallback: true });
  assert.equal(probed.container, "ogg");
  assert.equal(
    probed.durationSeconds,
    undefined,
    "probeOgg must not return truncated 1s duration for chained Ogg streams",
  );

  const demuxer = await openOggDemuxer(chainedFile);
  assert.ok(demuxer);
  const packets = [];
  for await (const pkt of demuxer.packets()) {
    packets.push(pkt);
  }
  assert.equal(packets.length, 102, "must decode all 102/102 packets across both chained streams");
  assert.equal(packets[0].data[1], 0x01);
  assert.equal(packets[50].data[1], 0x01);
  assert.equal(packets[51].data[1], 0x02);
  assert.equal(packets[101].data[1], 0x02);
  assert.ok(
    packets[101].timestampUs >= 2_000_000,
    `expected monotonic timestamps >= 2.0s, got ${packets[101].timestampUs} us`,
  );
  for (let i = 1; i < packets.length; i++) {
    assert.ok(
      packets[i].timestampUs >= packets[i - 1].timestampUs,
      `timestamp regressed at packet ${i}: ${packets[i].timestampUs} < ${packets[i - 1].timestampUs}`,
    );
  }

  const bounds = await scanContainerDecodedBounds(chainedFile, {
    maxDurationSeconds: 10,
    maxFloat32Bytes: 16 * 1024 * 1024,
  });
  assert.ok(bounds);
  assert.equal(bounds.exceeded, null);
  assert.ok(bounds.durationSeconds >= 2.0, `expected >= 2.0s scanned duration, got ${bounds.durationSeconds}`);

  // 2. Incompatible chained stream (channel count changes 2 -> 1) must explicitly reject
  const mismatchedBytes = joinBytes(
    buildOneSecondOpusLogicalStream(0x33333333, 2, 0x01),
    buildOneSecondOpusLogicalStream(0x44444444, 1, 0x02),
  );
  const mismatchedFile = makeSliceableFile(mismatchedBytes, "chained-mismatch.ogg", "audio/ogg");
  const mismatchedDemuxer = await openOggDemuxer(mismatchedFile);
  assert.ok(mismatchedDemuxer);
  await assert.rejects(async () => {
    for await (const pkt of mismatchedDemuxer.packets()) {
      assert.ok(pkt.data.length > 0);
    }
  }, /Unsupported chained Ogg Opus/);
});

test("unknown-duration 25-min 24 kbps Opus WebM (-live 1), resampling, multi-channel, and unbounded containers reject before arrayBuffer() or decodeAudioData()", async () => {
  const ebmlVintSize = (n) => {
    if (n < 0x7f) return new Uint8Array([0x80 | n]);
    if (n < 0x3fff) return new Uint8Array([0x40 | (n >> 8), n & 0xff]);
    if (n < 0x1fffff) return new Uint8Array([0x20 | (n >> 16), (n >> 8) & 0xff, n & 0xff]);
    return new Uint8Array([0x10 | (n >>> 24), (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
  };
  const ebmlElem = (idBytes, body) =>
    joinBytes(new Uint8Array(idBytes), ebmlVintSize(body.length), body);

  // Build a real-structure unknown-duration WebM (-live 1: unknown Segment size, no Info.Duration)
  // with 20 ms CBR Opus SimpleBlocks (TOC 0xFC = 48 kHz CELT 20 ms 1-frame).
  const buildLiveOpusWebmFile = ({
    name,
    durationSeconds,
    channels = 2,
    payloadBytes = 60, // 24 kbps @ 20 ms = 60 bytes/packet -> ~4.97 MB for 25 min
  }) => {
    const ebmlHeader = ebmlElem([0x1a, 0x45, 0xdf, 0xa3], new Uint8Array([0x42, 0x86, 0x81, 0x01]));
    const info = ebmlElem(
      [0x15, 0x49, 0xa9, 0x66],
      ebmlElem([0x2a, 0xd7, 0xb1], new Uint8Array([0x0f, 0x42, 0x40])), // 1 ms TimestampScale, NO Duration
    );
    const opusHead = new Uint8Array(19);
    opusHead.set(new TextEncoder().encode("OpusHead"), 0);
    opusHead[8] = 1;
    opusHead[9] = channels;
    const srFloat = new Uint8Array(4);
    new DataView(srFloat.buffer).setFloat32(0, 48000, false);
    const audioSettings = ebmlElem(
      [0xe1],
      joinBytes(
        ebmlElem([0xb5], srFloat),
        ebmlElem([0x9f], new Uint8Array([channels])),
      ),
    );
    const trackEntry = ebmlElem(
      [0xae],
      joinBytes(
        ebmlElem([0xd7], new Uint8Array([1])),
        ebmlElem([0x83], new Uint8Array([2])),
        ebmlElem([0x86], new TextEncoder().encode("A_OPUS")),
        ebmlElem([0x63, 0xa2], opusHead),
        audioSettings,
      ),
    );
    const tracks = ebmlElem([0x16, 0x54, 0xae, 0x6b], trackEntry);
    const segUnknownHeader = new Uint8Array([
      0x18, 0x53, 0x80, 0x67,
      0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, // unknown size (-live 1)
    ]);
    const prefix = joinBytes(ebmlHeader, segUnknownHeader, info, tracks);

    // 1 Cluster per second (50 x 20ms frames per cluster)
    const framesPerCluster = 50;
    const blockPayloadSize = 4 + payloadBytes; // trackVint(1) + relTc(2) + flags(1) + opusPacket
    const blockSize = 1 + ebmlVintSize(blockPayloadSize).length + blockPayloadSize;
    const totalClusters = Math.ceil(durationSeconds);
    const clusterTsLen = 1 + 1 + 4; // 0xE7 + 0x84 + 4-byte uint32 timestamp
    const clusterBodyLen = clusterTsLen + framesPerCluster * blockSize;
    const clusterHeaderLen = 4 + ebmlVintSize(clusterBodyLen).length;
    const clusterLen = clusterHeaderLen + clusterBodyLen;
    const totalSize = prefix.length + totalClusters * clusterLen;

    // Pre-build a reusable cluster template for fast virtual range reads
    const clusterTemplate = new Uint8Array(clusterLen);
    clusterTemplate.set([0x1f, 0x43, 0xb6, 0x75], 0);
    clusterTemplate.set(ebmlVintSize(clusterBodyLen), 4);
    clusterTemplate[clusterHeaderLen] = 0xe7;
    clusterTemplate[clusterHeaderLen + 1] = 0x84; // 4-byte cluster timestamp
    let p = clusterHeaderLen + clusterTsLen;
    const blockSizeVint = ebmlVintSize(blockPayloadSize);
    for (let f = 0; f < framesPerCluster; f++) {
      clusterTemplate[p++] = 0xa3; // SimpleBlock
      clusterTemplate.set(blockSizeVint, p);
      p += blockSizeVint.length;
      clusterTemplate[p++] = 0x81; // Track 1
      const relTc = f * 20;
      clusterTemplate[p++] = (relTc >> 8) & 0xff;
      clusterTemplate[p++] = relTc & 0xff;
      clusterTemplate[p++] = 0x80; // keyframe, no lacing
      clusterTemplate[p++] = 0xfc; // Opus TOC: 48 kHz CELT 20 ms 1-frame
      p += payloadBytes - 1;
    }

    let arrayBufferCalls = 0;
    const file = {
      name,
      size: totalSize,
      type: "audio/webm",
      slice(start = 0, end = totalSize) {
        const s = Math.max(0, Math.min(totalSize, start));
        const e = Math.max(s, Math.min(totalSize, end));
        const out = new Uint8Array(e - s);
        let pos = s;
        let outPos = 0;
        if (pos < prefix.length) {
          const take = Math.min(e, prefix.length) - pos;
          out.set(prefix.subarray(pos, pos + take), outPos);
          pos += take;
          outPos += take;
        }
        while (pos < e) {
          const rel = pos - prefix.length;
          const clusterIdx = Math.floor(rel / clusterLen);
          const inCluster = rel % clusterLen;
          const take = Math.min(e - pos, clusterLen - inCluster);
          const slice = clusterTemplate.slice(inCluster, inCluster + take);
          // Patch 4-byte big-endian cluster timestamp (clusterIdx * 1000 ms) if overlapped
          const tsStart = clusterHeaderLen + 2;
          const tsMs = clusterIdx * 1000;
          for (let b = 0; b < 4; b++) {
            const byteIdx = tsStart + b;
            if (byteIdx >= inCluster && byteIdx < inCluster + take) {
              slice[byteIdx - inCluster] = (tsMs >>> ((3 - b) * 8)) & 0xff;
            }
          }
          out.set(slice, outPos);
          pos += take;
          outPos += take;
        }
        return { async arrayBuffer() { return out.buffer; } };
      },
      async arrayBuffer() {
        arrayBufferCalls++;
        const full = await this.slice(0, totalSize).arrayBuffer();
        return full;
      },
      getArrayBufferCalls: () => arrayBufferCalls,
    };
    return file;
  };

  // 1. 25-minute (1500s) 48 kHz stereo 24 kbps CBR Opus WebM (-live 1):
  //    ~4.97 MB compressed (< 8 MiB old 64x ceiling!), but decodes to 576,000,000 Float32 bytes (> 512 MiB).
  const webm25Min = buildLiveOpusWebmFile({
    name: "live-25min-24kbps.webm",
    durationSeconds: 1500,
    channels: 2,
    payloadBytes: 60,
  });
  assert.ok(
    webm25Min.size > 4_500_000 && webm25Min.size < 5_500_000,
    `expected ~4.97 MB file, got ${webm25Min.size} bytes`,
  );
  let decodeCalls25Min = 0;
  let closeCalls25Min = 0;
  await assert.rejects(
    () =>
      decodeAndResampleMedia(webm25Min, {
        disableHtmlAudioFallback: true,
        AudioContextCtor: class {
          sampleRate = 48000;
          async decodeAudioData() {
            decodeCalls25Min++;
            throw new Error("decodeAudioData() must not be called");
          }
          async close() {
            closeCalls25Min++;
          }
        },
        OfflineAudioContextCtor: class {},
      }),
    /内存/,
  );
  assert.equal(webm25Min.getArrayBufferCalls(), 0, "must not call file.arrayBuffer() on 25-min 24 kbps WebM");
  assert.equal(decodeCalls25Min, 0, "must not call decodeAudioData() on 25-min 24 kbps WebM");
  assert.equal(closeCalls25Min, 1, "must close AudioContext on pre-decode rejection");

  // 2. Resampling guard: 12-min (720s) 48 kHz stereo WebM fits in 512 MiB at 48 kHz (276 MB),
  //    but exceeds 512 MiB when AudioContext resamples to 96 kHz (553 MB).
  const webm12Min = buildLiveOpusWebmFile({
    name: "live-12min-96k-ctx.webm",
    durationSeconds: 720,
    channels: 2,
    payloadBytes: 60,
  });
  let decodeCalls96k = 0;
  await assert.rejects(
    () =>
      decodeAndResampleMedia(webm12Min, {
        disableHtmlAudioFallback: true,
        AudioContextCtor: class {
          sampleRate = 96000;
          async decodeAudioData() {
            decodeCalls96k++;
            throw new Error("decodeAudioData() must not be called");
          }
          async close() {}
        },
        OfflineAudioContextCtor: class {},
      }),
    /内存/,
  );
  assert.equal(webm12Min.getArrayBufferCalls(), 0);
  assert.equal(decodeCalls96k, 0);

  // 3. Multi-channel guard: 9-min (540s) 48 kHz 6-channel (5.1) WebM decodes to 622 MB Float32 (> 512 MiB).
  const webm9Min6Ch = buildLiveOpusWebmFile({
    name: "live-9min-6ch.webm",
    durationSeconds: 540,
    channels: 6,
    payloadBytes: 90,
  });
  let decodeCalls6Ch = 0;
  await assert.rejects(
    () =>
      decodeAndResampleMedia(webm9Min6Ch, {
        disableHtmlAudioFallback: true,
        AudioContextCtor: class {
          sampleRate = 48000;
          async decodeAudioData() {
            decodeCalls6Ch++;
            throw new Error("decodeAudioData() must not be called");
          }
          async close() {}
        },
        OfflineAudioContextCtor: class {},
      }),
    /内存/,
  );
  assert.equal(webm9Min6Ch.getArrayBufferCalls(), 0);
  assert.equal(decodeCalls6Ch, 0);

  // 4. Short 2-second unknown-duration Opus WebM (-live 1) passes bounded check and decodes normally
  const webm2Sec = buildLiveOpusWebmFile({
    name: "live-2sec.webm",
    durationSeconds: 2,
    channels: 2,
    payloadBytes: 60,
  });
  let decodeCalls2Sec = 0;
  const ok2Sec = await decodeAndResampleMedia(webm2Sec, {
    disableHtmlAudioFallback: true,
    AudioContextCtor: class {
      sampleRate = 48000;
      async decodeAudioData() {
        decodeCalls2Sec++;
        return { duration: 2, length: 96000, sampleRate: 48000, numberOfChannels: 2 };
      }
      async close() {}
    },
    OfflineAudioContextCtor: class {
      constructor(_ch, len) {
        this._len = len;
        this.destination = {};
      }
      createBufferSource() {
        return { buffer: null, connect() {}, start() {} };
      }
      async startRendering() {
        return { getChannelData: () => new Float32Array(this._len) };
      }
    },
  });
  assert.equal(webm2Sec.getArrayBufferCalls(), 1);
  assert.equal(decodeCalls2Sec, 1);
  assert.equal(ok2Sec.durationSeconds, 2);

  // 5. Unbounded container (> 64 KiB Ogg Vorbis with no tail granule -> openOggDemuxer returns null)
  //    must decline whole-file fallback before calling arrayBuffer() or decodeAudioData()
  const vorbisBos = new Uint8Array(64);
  vorbisBos.set(new TextEncoder().encode("OggS"), 0);
  vorbisBos[5] = 0x02;
  vorbisBos[26] = 1;
  vorbisBos[27] = 30;
  vorbisBos[28] = 0x01;
  vorbisBos.set(new TextEncoder().encode("vorbis"), 29);
  vorbisBos[39] = 2; // channels
  new DataView(vorbisBos.buffer).setUint32(40, 48000, true);
  let vorbisArrayBufferCalls = 0;
  let vorbisDecodeCalls = 0;
  const unboundedVorbis = {
    name: "unbounded-vorbis.ogg",
    size: 512 * 1024,
    type: "audio/ogg",
    slice(start = 0, end = 512 * 1024) {
      const sub = start < vorbisBos.length ? vorbisBos.slice(start, Math.min(end, vorbisBos.length)) : new Uint8Array(0);
      return { async arrayBuffer() { return sub.buffer; } };
    },
    async arrayBuffer() {
      vorbisArrayBufferCalls++;
      throw new Error("file.arrayBuffer() must not be called when no bound can be established");
    },
  };
  await assert.rejects(
    () =>
      decodeAndResampleMedia(unboundedVorbis, {
        disableHtmlAudioFallback: true,
        AudioContextCtor: class {
          sampleRate = 48000;
          async decodeAudioData() {
            vorbisDecodeCalls++;
            throw new Error("decodeAudioData() must not be called");
          }
          async close() {}
        },
        OfflineAudioContextCtor: class {},
      }),
    /内存/,
  );
  assert.equal(vorbisArrayBufferCalls, 0);
  assert.equal(vorbisDecodeCalls, 0);
});

test("openMp4Demuxer and probeMediaDuration handle mixed MP4 (initial moov samples + subsequent moof fragments)", async () => {
  const { openMp4Demuxer } = await import(demuxerUrl);
  const joinBytes = (...parts) => {
    const total = parts.reduce((acc, p) => acc + p.length, 0);
    const out = new Uint8Array(total);
    let pos = 0;
    for (const p of parts) {
      out.set(p, pos);
      pos += p.length;
    }
    return out;
  };
  const makeBox = (type, payload) => {
    const out = new Uint8Array(8 + payload.length);
    new DataView(out.buffer).setUint32(0, out.length, false);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(payload, 8);
    return out;
  };
  const makeFullBox = (type, version, flags, payload) => {
    const body = new Uint8Array(4 + payload.length);
    body[0] = version;
    body[1] = (flags >> 16) & 0xff;
    body[2] = (flags >> 8) & 0xff;
    body[3] = flags & 0xff;
    body.set(payload, 4);
    return makeBox(type, body);
  };
  const makeTkhd = (trackId) => {
    const body = new Uint8Array(80);
    new DataView(body.buffer).setUint32(8, trackId, false);
    return makeFullBox("tkhd", 0, 3, body);
  };
  const makeMdhd = (timescale, duration) => {
    const body = new Uint8Array(20);
    const v = new DataView(body.buffer);
    v.setUint32(8, timescale, false);
    v.setUint32(12, duration, false);
    return makeFullBox("mdhd", 0, 0, body);
  };
  const makeHdlr = (handlerType) => {
    const body = new Uint8Array(20);
    for (let i = 0; i < 4; i++) body[4 + i] = handlerType.charCodeAt(i);
    return makeFullBox("hdlr", 0, 0, body);
  };
  const makeTrex = (trackId, defaultDuration, defaultSize) => {
    const body = new Uint8Array(20);
    const v = new DataView(body.buffer);
    v.setUint32(0, trackId, false);
    v.setUint32(4, 1, false);
    v.setUint32(8, defaultDuration, false);
    v.setUint32(12, defaultSize, false);
    return makeFullBox("trex", 0, 0, body);
  };
  const makeTfdt = (baseDecodeTime) => {
    const body = new Uint8Array(4);
    new DataView(body.buffer).setUint32(0, baseDecodeTime, false);
    return makeFullBox("tfdt", 0, 0, body);
  };
  const makeTfhd = (trackId, flags, defaultDuration) => {
    const hasDefaultDur = (flags & 0x000008) !== 0;
    const body = new Uint8Array(4 + (hasDefaultDur ? 4 : 0));
    const v = new DataView(body.buffer);
    v.setUint32(0, trackId, false);
    if (hasDefaultDur) v.setUint32(4, defaultDuration, false);
    return makeFullBox("tfhd", 0, flags, body);
  };
  const makeTrun = (dataOffset, sizes, durations) => {
    const hasDur = Array.isArray(durations);
    const flags = 0x000201 | (hasDur ? 0x000100 : 0);
    const stride = hasDur ? 8 : 4;
    const body = new Uint8Array(8 + sizes.length * stride);
    const v = new DataView(body.buffer);
    v.setUint32(0, sizes.length, false);
    v.setInt32(4, dataOffset, false);
    for (let i = 0; i < sizes.length; i++) {
      let off = 8 + i * stride;
      if (hasDur) {
        v.setUint32(off, durations[i], false);
        off += 4;
      }
      v.setUint32(off, sizes[i], false);
    }
    return makeFullBox("trun", 0, flags, body);
  };

  // Mirror FFmpeg: ffmpeg -f lavfi -i "anullsrc=r=48000:cl=stereo:d=4" -c:a aac -frag_duration 1000000 mixed.mp4
  // without empty_moov:
  //   - Initial moov holds 47 AAC frames (47 * 1024 = 48128 ticks = 1.002667 s)
  //   - Subsequent 3 moof/mdat fragments hold 47 + 47 + 48 = 142 frames (total 189 packets)
  //   - Final frame has duration 512 ticks -> total 193024 / 48000 = 4.021333 s
  const timescale = 48000;
  const totalPackets = 189;
  const expectedPayloads = Array.from({ length: totalPackets }, (_, i) => {
    const len = 6 + (i % 5);
    const pkt = new Uint8Array(len);
    pkt[0] = 0xde;
    pkt[1] = i & 0xff;
    pkt[2] = (i >> 8) & 0xff;
    for (let j = 3; j < len; j++) pkt[j] = (i * 7 + j) & 0xff;
    return pkt;
  });

  const moovCount = 47;
  const frag1Count = 47;
  const frag2Count = 47;
  const frag3Count = 48;

  const moovPackets = expectedPayloads.slice(0, moovCount);
  const frag1Packets = expectedPayloads.slice(moovCount, moovCount + frag1Count);
  const frag2Packets = expectedPayloads.slice(
    moovCount + frag1Count,
    moovCount + frag1Count + frag2Count,
  );
  const frag3Packets = expectedPayloads.slice(moovCount + frag1Count + frag2Count);

  const asc = new Uint8Array([0x11, 0x90]); // AAC-LC 48 kHz stereo
  const esdsPayload = new Uint8Array([
    0x03, 21, 0x00, 0x01, 0x00,
    0x04, 15, 0x40, 0x15, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0x05, 2, asc[0], asc[1],
  ]);
  const audioEntryBody = new Uint8Array(28);
  const aev = new DataView(audioEntryBody.buffer);
  aev.setUint16(16, 2, false);
  aev.setUint32(24, timescale << 16, false);
  const mp4aEntry = makeBox(
    "mp4a",
    joinBytes(audioEntryBody, makeFullBox("esds", 0, 0, esdsPayload)),
  );

  // Build stts (47 x 1024), stsc (1 chunk of 47 samples), stsz (47 sizes)
  const sttsBody = new Uint8Array(12);
  new DataView(sttsBody.buffer).setUint32(0, 1, false);
  new DataView(sttsBody.buffer).setUint32(4, moovCount, false);
  new DataView(sttsBody.buffer).setUint32(8, 1024, false);
  const stscBody = new Uint8Array(16);
  new DataView(stscBody.buffer).setUint32(0, 1, false);
  new DataView(stscBody.buffer).setUint32(4, 1, false);
  new DataView(stscBody.buffer).setUint32(8, moovCount, false);
  new DataView(stscBody.buffer).setUint32(12, 1, false);
  const stszBody = new Uint8Array(8 + moovCount * 4);
  const stszView = new DataView(stszBody.buffer);
  stszView.setUint32(0, 0, false);
  stszView.setUint32(4, moovCount, false);
  for (let i = 0; i < moovCount; i++) {
    stszView.setUint32(8 + i * 4, moovPackets[i].length, false);
  }

  const mvhdBody = new Uint8Array(96);
  // mvhd reports only the initial moov duration (1.002667 s -> 1003 ms) as FFmpeg does without empty_moov
  new DataView(mvhdBody.buffer).setUint32(8, 1000, false);
  new DataView(mvhdBody.buffer).setUint32(12, 1003, false);
  const mvhd = makeFullBox("mvhd", 0, 0, mvhdBody);
  const ftyp = makeBox("ftyp", new TextEncoder().encode("iso5\x00\x00\x02\x00iso5mp41"));

  const buildMixedMp4 = (includeMvex) => {
    const buildMoovWithOffset = (mdatPayloadOffset) => {
      const stcoBody = new Uint8Array(8);
      new DataView(stcoBody.buffer).setUint32(0, 1, false);
      new DataView(stcoBody.buffer).setUint32(4, mdatPayloadOffset, false);

      const audioTrak = makeBox(
        "trak",
        joinBytes(
          makeTkhd(1),
          makeBox(
            "mdia",
            joinBytes(
              makeMdhd(timescale, moovCount * 1024),
              makeHdlr("soun"),
              makeBox(
                "minf",
                makeBox(
                  "stbl",
                  joinBytes(
                    makeFullBox("stsd", 0, 0, joinBytes(new Uint8Array([0, 0, 0, 1]), mp4aEntry)),
                    makeFullBox("stts", 0, 0, sttsBody),
                    makeFullBox("stsc", 0, 0, stscBody),
                    makeFullBox("stsz", 0, 0, stszBody),
                    makeFullBox("stco", 0, 0, stcoBody),
                  ),
                ),
              ),
            ),
          ),
        ),
      );

      const children = [mvhd, audioTrak];
      if (includeMvex) {
        children.push(makeBox("mvex", makeTrex(1, 1024, 0)));
      }
      return makeBox("moov", joinBytes(...children));
    };

    const placeholderMoov = buildMoovWithOffset(0);
    const initialMdatPayloadOffset = ftyp.length + placeholderMoov.length + 8;
    const moov = buildMoovWithOffset(initialMdatPayloadOffset);
    const initialMdat = makeBox("mdat", joinBytes(...moovPackets));

    const buildFragment = (seqNum, pkts, { baseDecodeTime, durations }) => {
      const mfhd = makeFullBox("mfhd", 0, 0, new Uint8Array([0, 0, 0, seqNum]));
      const tfhd = makeTfhd(1, 0x020008, 1024); // default-base-is-moof + default-sample-duration
      const sizes = pkts.map((p) => p.length);
      const makeMoof = (dataOffset) => {
        const trafParts = [tfhd];
        if (baseDecodeTime !== undefined) {
          trafParts.push(makeTfdt(baseDecodeTime));
        }
        trafParts.push(makeTrun(dataOffset, sizes, durations));
        return makeBox("moof", joinBytes(mfhd, makeBox("traf", joinBytes(...trafParts))));
      };
      const placeholder = makeMoof(0);
      const moof = makeMoof(placeholder.length + 8);
      const mdat = makeBox("mdat", joinBytes(...pkts));
      return joinBytes(moof, mdat);
    };

    const frag1 = buildFragment(1, frag1Packets, { baseDecodeTime: 47 * 1024 });
    // Fragment 2 omits tfdt to verify monotonic continuation from Fragment 1
    const frag2 = buildFragment(2, frag2Packets, {});
    // Fragment 3 includes per-sample durations with a 512-tick trailing frame (total 193024 / 48000 = 4.021333 s)
    const frag3Durations = Array.from({ length: frag3Count }, (_, i) =>
      i === frag3Count - 1 ? 512 : 1024,
    );
    const frag3 = buildFragment(3, frag3Packets, {
      baseDecodeTime: (47 + 47 + 47) * 1024,
      durations: frag3Durations,
    });

    return joinBytes(ftyp, moov, initialMdat, frag1, frag2, frag3);
  };

  const makeSliceableFile = (bytes, name, type) => ({
    name,
    type,
    size: bytes.length,
    slice(start = 0, end = bytes.length) {
      const sub = bytes.slice(start, end);
      return { async arrayBuffer() { return sub.buffer; } };
    },
    async arrayBuffer() {
      return bytes.slice().buffer;
    },
  });

  for (const includeMvex of [true, false]) {
    const bytes = buildMixedMp4(includeMvex);
    const file = makeSliceableFile(
      bytes,
      includeMvex ? "mixed.mp4" : "mixed-no-mvex.mp4",
      "video/mp4",
    );

    const probed = await probeMediaDuration(file, { disableHtmlAudioFallback: true });
    assert.equal(probed.container, "mp4");
    assert.equal(typeof probed.durationSeconds, "number");
    assert.ok(
      Math.abs(probed.durationSeconds - 193024 / 48000) < 1e-6,
      `expected ~4.021333 s (193024/48000), got ${probed.durationSeconds} (includeMvex=${includeMvex})`,
    );

    const demuxer = await openMp4Demuxer(file);
    assert.ok(demuxer, `mixed MP4 must open (includeMvex=${includeMvex})`);

    const emitted = [];
    for await (const pkt of demuxer.packets()) {
      emitted.push(pkt);
    }
    assert.equal(
      emitted.length,
      totalPackets,
      `expected all ${totalPackets} packets (47 moov + 142 moof), got ${emitted.length} (includeMvex=${includeMvex})`,
    );

    for (let i = 0; i < totalPackets; i++) {
      assert.deepEqual(emitted[i].data, expectedPayloads[i], `payload mismatch at packet ${i}`);
      if (i > 0) {
        assert.ok(
          emitted[i].timestampUs > emitted[i - 1].timestampUs,
          `timestamps must increase monotonically at packet ${i}`,
        );
      }
    }

    assert.equal(emitted[0].timestampUs, 0);
    assert.equal(emitted[46].timestampUs, Math.round((46 * 1024 / timescale) * 1_000_000));
    assert.equal(emitted[47].timestampUs, Math.round((47 * 1024 / timescale) * 1_000_000));
    assert.equal(emitted[94].timestampUs, Math.round((94 * 1024 / timescale) * 1_000_000));
    assert.equal(emitted[188].timestampUs, Math.round((188 * 1024 / timescale) * 1_000_000));
    assert.equal(emitted[188].durationUs, Math.round((512 / timescale) * 1_000_000));
  }
});

test("8-minute 5.1 fragmented AAC MP4 (six.mp4) and unknown-channel-count containers reject pre-decode with 0 arrayBuffer/decodeAudioData calls", async () => {
  const { probeMediaDuration, openMp4Demuxer } = await import(demuxerUrl);

  const timescale = 48000;
  const totalPackets = 22501; // 480.021333 s at 1024 samples/packet -> 552,984,576 Float32 bytes (> 512 MiB)
  const packetsPerFrag = 469; // 47 * 469 + 458 = 22,501 (48 fragments ~ 10s each, matching -frag_duration 10000000)
  const payloadBytesPerPacket = 4;

  const buildFragmented51Mp4 = ({ stsdChannels, ascBytes }) => {
    const ftyp = makeBox(
      "ftyp",
      new TextEncoder().encode("iso5\x00\x00\x02\x00iso5iso6mp41"),
    );

    const mvhdBody = new Uint8Array(96);
    const mvhdView = new DataView(mvhdBody.buffer);
    mvhdView.setUint32(8, 1000, false);
    mvhdView.setUint32(12, 0, false); // empty_moov: unknown duration in mvhd
    const mvhd = makeFullBox("mvhd", 0, 0, mvhdBody);

    const tkhdBody = new Uint8Array(80);
    new DataView(tkhdBody.buffer).setUint32(8, 1, false); // track_ID = 1
    const tkhd = makeFullBox("tkhd", 0, 3, tkhdBody);

    const mdhdBody = new Uint8Array(20);
    const mdhdView = new DataView(mdhdBody.buffer);
    mdhdView.setUint32(8, timescale, false);
    mdhdView.setUint32(12, 0, false);
    const mdhd = makeFullBox("mdhd", 0, 0, mdhdBody);

    const hdlrBody = new Uint8Array(25);
    hdlrBody.set(new TextEncoder().encode("soun"), 4);
    const hdlr = makeFullBox("hdlr", 0, 0, hdlrBody);

    // esds with AudioSpecificConfig (e.g. [0x11, 0xb0] = AAC-LC 48 kHz 5.1/6ch)
    const dsi = new Uint8Array([0x05, ascBytes.length, ...ascBytes]);
    const dcdBody = new Uint8Array(13);
    dcdBody[0] = 0x40;
    const dcd = joinBytes(new Uint8Array([0x04, dcdBody.length + dsi.length]), dcdBody, dsi);
    const esDesc = joinBytes(
      new Uint8Array([0x03, 3 + dcd.length, 0x00, 0x01, 0x00]),
      dcd,
    );
    const esds = makeFullBox("esds", 0, 0, esDesc);

    const entryHdr = new Uint8Array(28);
    const entryView = new DataView(entryHdr.buffer);
    entryView.setUint16(6, 1, false);
    entryView.setUint16(16, stsdChannels, false);
    entryView.setUint16(18, 16, false);
    entryView.setUint32(24, timescale << 16, false);
    const stsd = makeFullBox(
      "stsd",
      0,
      0,
      new Uint8Array([0, 0, 0, 1]),
      makeBox("mp4a", entryHdr, esds),
    );

    const stts = makeFullBox("stts", 0, 0, new Uint8Array([0, 0, 0, 0]));
    const stsc = makeFullBox("stsc", 0, 0, new Uint8Array([0, 0, 0, 0]));
    const stsz = makeFullBox("stsz", 0, 0, new Uint8Array(8)); // sampleCount = 0 (empty_moov)
    const stco = makeFullBox("stco", 0, 0, new Uint8Array([0, 0, 0, 0]));

    const stbl = makeBox("stbl", stsd, stts, stsc, stsz, stco);
    const minf = makeBox("minf", stbl);
    const mdia = makeBox("mdia", mdhd, hdlr, minf);
    const trak = makeBox("trak", tkhd, mdia);

    // mvex -> trex with defaultSampleDuration = 1024, defaultSampleSize = 4
    const trexBody = new Uint8Array(20);
    const trexView = new DataView(trexBody.buffer);
    trexView.setUint32(0, 1, false); // track_ID = 1
    trexView.setUint32(4, 1, false); // default_sample_description_index
    trexView.setUint32(8, 1024, false); // default_sample_duration
    trexView.setUint32(12, payloadBytesPerPacket, false); // default_sample_size
    const mvex = makeBox("mvex", makeFullBox("trex", 0, 0, trexBody));
    const moov = makeBox("moov", mvhd, trak, mvex);

    const fragments = [];
    let remaining = totalPackets;
    let seqNum = 1;
    let baseDecodeTime = 0;
    while (remaining > 0) {
      const count = Math.min(packetsPerFrag, remaining);
      remaining -= count;

      const mfhdBody = new Uint8Array(4);
      new DataView(mfhdBody.buffer).setUint32(0, seqNum++, false);
      const mfhd = makeFullBox("mfhd", 0, 0, mfhdBody);

      // tfhd: track_ID = 1, default-base-is-moof (0x020000)
      const tfhdBody = new Uint8Array(4);
      new DataView(tfhdBody.buffer).setUint32(0, 1, false);
      const tfhd = makeFullBox("tfhd", 0, 0x020000, tfhdBody);

      const tfdtBody = new Uint8Array(8);
      new DataView(tfdtBody.buffer).setBigUint64(0, BigInt(baseDecodeTime), false);
      const tfdt = makeFullBox("tfdt", 1, 0, tfdtBody);

      // trun: data-offset-present (0x000001), uses trex defaults for duration & size
      const buildTrun = (dataOffset) => {
        const body = new Uint8Array(8);
        const view = new DataView(body.buffer);
        view.setUint32(0, count, false);
        view.setInt32(4, dataOffset, false);
        return makeFullBox("trun", 0, 0x000001, body);
      };

      const dummyMoof = makeBox("moof", mfhd, makeBox("traf", tfhd, tfdt, buildTrun(0)));
      const moof = makeBox("moof", mfhd, makeBox("traf", tfhd, tfdt, buildTrun(dummyMoof.length + 8)));
      const mdat = makeBox("mdat", new Uint8Array(count * payloadBytesPerPacket));
      fragments.push(moof, mdat);
      baseDecodeTime += count * 1024;
    }

    return joinBytes(ftyp, moov, ...fragments);
  };

  // Test both stsd.channelcount=6 and ISO BMFF stsd.channelcount=2 with 5.1 esds (0x11 0xb0)
  for (const stsdChannels of [6, 2]) {
    const bytes = buildFragmented51Mp4({
      stsdChannels,
      ascBytes: new Uint8Array([0x11, 0xb0]), // AAC-LC, 48 kHz, channelConfiguration=6 (5.1)
    });

    let arrayBufferCalls = 0;
    let decodeAudioDataCalls = 0;
    const file = {
      name: `six-stsd${stsdChannels}.mp4`,
      type: "video/mp4",
      size: bytes.length,
      slice(start = 0, end = bytes.length) {
        const sub = bytes.slice(start, end);
        return { async arrayBuffer() { return sub.buffer; } };
      },
      async arrayBuffer() {
        arrayBufferCalls++;
        return bytes.slice().buffer;
      },
    };

    const probed = await probeMediaDuration(file, { disableHtmlAudioFallback: true });
    assert.equal(probed.container, "mp4");
    assert.equal(probed.sampleRate, 48000, `probeMp4 must report 48 kHz (stsdChannels=${stsdChannels})`);
    assert.equal(probed.numberOfChannels, 6, `probeMp4 must report 6 channels for 5.1 (stsdChannels=${stsdChannels})`);
    assert.ok(
      Math.abs((probed.durationSeconds ?? 0) - (totalPackets * 1024) / timescale) < 1e-6,
      `expected ~480.021333 s, got ${probed.durationSeconds}`,
    );

    const demuxer = await openMp4Demuxer(file);
    assert.ok(demuxer);
    assert.equal(demuxer.config.numberOfChannels, 6);
    assert.equal(demuxer.config.sampleRate, 48000);

    await assert.rejects(
      () =>
        decodeAndResampleMedia(file, {
          disableHtmlAudioFallback: true,
          AudioContextCtor: class {
            sampleRate = 48000;
            async decodeAudioData() {
              decodeAudioDataCalls++;
              throw new Error("decodeAudioData() must not be called for 8-min 5.1 MP4");
            }
            async close() {}
          },
          OfflineAudioContextCtor: class {},
        }),
      /内存/,
    );
    assert.equal(arrayBufferCalls, 0, `file.arrayBuffer() must not be called (stsdChannels=${stsdChannels})`);
    assert.equal(decodeAudioDataCalls, 0, `decodeAudioData() must not be called (stsdChannels=${stsdChannels})`);
  }

  // Also verify defense-in-depth when probed duration is known WITHOUT numberOfChannels/sampleRate
  // (e.g. a 5.1 WebM with EBML Info Duration, where probeWebm omits channel count):
  // decodeAndRenderWithWebAudio must NOT assume stereo and must still run bounded scanning.
  const ebmlVint = (value) => {
    if (value < 0x7f) return new Uint8Array([0x80 | value]);
    if (value < 0x3fff) return new Uint8Array([0x40 | (value >> 8), value & 0xff]);
    if (value < 0x1fffff) {
      return new Uint8Array([0x20 | (value >> 16), (value >> 8) & 0xff, value & 0xff]);
    }
    return new Uint8Array([
      0x10 | (value >>> 24),
      (value >>> 16) & 0xff,
      (value >>> 8) & 0xff,
      value & 0xff,
    ]);
  };
  const ebmlElem = (idBytes, payload) =>
    joinBytes(new Uint8Array(idBytes), ebmlVint(payload.length), payload);

  const ebmlHeader = ebmlElem([0x1a, 0x45, 0xdf, 0xa3], ebmlElem([0x42, 0x86], new Uint8Array([1])));
  const durationBuf = new Uint8Array(8);
  new DataView(durationBuf.buffer).setFloat64(0, 480000, false); // 480 s in 1 ms ticks
  const info = ebmlElem(
    [0x15, 0x49, 0xa9, 0x66],
    joinBytes(
      ebmlElem([0x2a, 0xd7, 0xb1], new Uint8Array([0x0f, 0x42, 0x40])), // 1,000,000 ns
      ebmlElem([0x44, 0x89], durationBuf), // known duration = 480 s (stereo would be ~184 MiB < 512 MiB!)
    ),
  );
  const opusHead51 = new Uint8Array(19);
  opusHead51.set(new TextEncoder().encode("OpusHead"), 0);
  opusHead51[8] = 1;
  opusHead51[9] = 6; // 5.1 (6 channels)
  new DataView(opusHead51.buffer).setUint32(12, 48000, true);
  const freqBuf = new Uint8Array(4);
  new DataView(freqBuf.buffer).setFloat32(0, 48000, false);
  const trackEntry = ebmlElem(
    [0xae],
    joinBytes(
      ebmlElem([0xd7], new Uint8Array([1])),
      ebmlElem([0x83], new Uint8Array([2])),
      ebmlElem([0x86], new TextEncoder().encode("A_OPUS")),
      ebmlElem([0x63, 0xa2], opusHead51),
      ebmlElem([0xe1], joinBytes(ebmlElem([0xb5], freqBuf), ebmlElem([0x9f], new Uint8Array([6])))),
    ),
  );
  const tracks = ebmlElem([0x16, 0x54, 0xae, 0x6b], trackEntry);

  // Build 48 clusters x 500 x 20ms Opus packets = 480 s of 5.1 audio (~553 MiB Float32 > 512 MiB)
  const webmClusters = [];
  for (let c = 0; c < 48; c++) {
    const clusterTimeMs = c * 10000;
    const tcBytes = new Uint8Array([
      (clusterTimeMs >>> 24) & 0xff,
      (clusterTimeMs >>> 16) & 0xff,
      (clusterTimeMs >>> 8) & 0xff,
      clusterTimeMs & 0xff,
    ]);
    const tcElem = ebmlElem([0xe7], tcBytes);
    const blockCount = 500;
    const blockSize = 7; // 0xa3 + vint(5) + track(0x81) + relTc(2) + flags(1) + toc(0xf8 = 20ms Opus)
    const clusterBody = new Uint8Array(tcElem.length + blockCount * blockSize);
    clusterBody.set(tcElem, 0);
    let pos = tcElem.length;
    for (let i = 0; i < blockCount; i++) {
      const relTc = i * 20;
      clusterBody[pos++] = 0xa3;
      clusterBody[pos++] = 0x85; // 5 bytes
      clusterBody[pos++] = 0x81; // track 1
      clusterBody[pos++] = (relTc >> 8) & 0xff;
      clusterBody[pos++] = relTc & 0xff;
      clusterBody[pos++] = 0x80; // keyframe
      clusterBody[pos++] = 0xf8; // Opus 20ms 1-frame TOC
    }
    webmClusters.push(ebmlElem([0x1f, 0x43, 0xb6, 0x75], clusterBody));
  }
  const webm51Bytes = joinBytes(
    ebmlHeader,
    ebmlElem([0x18, 0x53, 0x80, 0x67], joinBytes(info, tracks, ...webmClusters)),
  );

  let webmArrayBufferCalls = 0;
  let webmDecodeCalls = 0;
  const webm51File = {
    name: "eight-min-51.webm",
    type: "audio/webm",
    size: webm51Bytes.length,
    slice(start = 0, end = webm51Bytes.length) {
      const sub = webm51Bytes.slice(start, end);
      return { async arrayBuffer() { return sub.buffer; } };
    },
    async arrayBuffer() {
      webmArrayBufferCalls++;
      return webm51Bytes.slice().buffer;
    },
  };

  const webmProbed = await probeMediaDuration(webm51File, { disableHtmlAudioFallback: true });
  assert.equal(webmProbed.container, "webm");
  assert.equal(webmProbed.durationSeconds, 480);
  assert.equal(webmProbed.numberOfChannels, undefined, "probeWebm leaves channel count unknown");

  await assert.rejects(
    () =>
      decodeAndResampleMedia(webm51File, {
        disableHtmlAudioFallback: true,
        AudioContextCtor: class {
          sampleRate = 48000;
          async decodeAudioData() {
            webmDecodeCalls++;
            throw new Error("decodeAudioData() must not be called for 8-min 5.1 WebM");
          }
          async close() {}
        },
        OfflineAudioContextCtor: class {},
      }),
    /内存/,
  );
  assert.equal(webmArrayBufferCalls, 0, "file.arrayBuffer() must not be called for 8-min 5.1 WebM");
  assert.equal(webmDecodeCalls, 0, "decodeAudioData() must not be called for 8-min 5.1 WebM");
});

test("runRecordsMediaImport defers saveMediaBlob until first non-empty transcript segment, writes at most once, and reports quota/limit warnings", async () => {
  const { runRecordsMediaImport, createSegmentJournal } =
    await loadRecordsMediaImport();
  const origFetch = globalThis.fetch;
  const journal = createSegmentJournal(null);

  const makeMockAudioStore = (saveResultFactory) => {
    const savedBlobs = [];
    const updatedDurations = [];
    return {
      savedBlobs,
      updatedDurations,
      store: {
        async appendLiveChunk() {
          return { ok: true, totalBytes: 0, chunkIndex: 0 };
        },
        async saveMediaBlob(input) {
          savedBlobs.push(input);
          if (saveResultFactory) return saveResultFactory(input);
          return {
            ok: true,
            totalBytes: input.blob.size,
            chunkIndex: 0,
            sessionIndex: 0,
          };
        },
        async updateSessionDuration(classroomId, sessionIndex, durationMs) {
          updatedDurations.push({ classroomId, sessionIndex, durationMs });
        },
        async getAudioMetadata() {
          return null;
        },
        async getClassroomAudio() {
          return null;
        },
        async deleteClassroomAudio() {},
        close() {},
      },
    };
  };

  // Helper: 2-chunk WAV (35 seconds -> 2 chunks at 30s chunk size)
  const makeTwoChunkEnv = () => createFakeAudioEnv(35);

  try {
    // 1. Chunk 0 failure (HTTP 500) -> 0 saveMediaBlob calls and 0 updateSessionDuration calls
    {
      const env = createFakeAudioEnv(4);
      const mock = makeMockAudioStore();
      try {
        globalThis.fetch = async (url, init) => {
          const path = String(url);
          if (path === "/api/classrooms" && init?.method === "POST") {
            return new Response(
              JSON.stringify({ id: "cls-defer-fail", title: "Chunk 0 Fail" }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          if (path === "/api/gemini/transcribe") {
            return new Response(JSON.stringify({ error: "Gemini failure" }), {
              status: 400,
              headers: { "Content-Type": "application/json" },
            });
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        };

        await assert.rejects(
          () =>
            runRecordsMediaImport({
              file: env.file,
              title: "Chunk 0 Fail",
              settings: { ...baseImportSettings, retainLocalAudio: true },
              retainLocalAudio: true,
              signal: new AbortController().signal,
              onProgress: () => {},
              journal,
              audioStore: mock.store,
            }),
        );
        assert.equal(mock.savedBlobs.length, 0, "chunk 0 failure must not call saveMediaBlob");
        assert.equal(mock.updatedDurations.length, 0, "chunk 0 failure must not call updateSessionDuration");
      } finally {
        env.restore();
      }
    }

    // 2. Abort during chunk 0 before any transcript arrives -> 0 saveMediaBlob calls
    {
      const env = createFakeAudioEnv(4);
      const mock = makeMockAudioStore();
      const abort = new AbortController();
      try {
        globalThis.fetch = async (url, init) => {
          const path = String(url);
          if (path === "/api/classrooms" && init?.method === "POST") {
            return new Response(
              JSON.stringify({ id: "cls-defer-abort", title: "Chunk 0 Abort" }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          if (path === "/api/gemini/transcribe") {
            abort.abort();
            const err = new Error("Aborted");
            err.name = "AbortError";
            throw err;
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        };

        const res = await runRecordsMediaImport({
          file: env.file,
          title: "Chunk 0 Abort",
          settings: { ...baseImportSettings, retainLocalAudio: true },
          retainLocalAudio: true,
          signal: abort.signal,
          onProgress: () => {},
          journal,
          audioStore: mock.store,
        });
        assert.equal(res.phase, "cancelled");
        assert.equal(mock.savedBlobs.length, 0, "chunk 0 abort must not call saveMediaBlob");
        assert.equal(mock.updatedDurations.length, 0, "chunk 0 abort must not call updateSessionDuration");
      } finally {
        env.restore();
      }
    }

    // 3. Empty transcript on all chunks -> 0 saveMediaBlob calls
    {
      const env = createFakeAudioEnv(4);
      const mock = makeMockAudioStore();
      try {
        globalThis.fetch = async (url, init) => {
          const path = String(url);
          if (path === "/api/classrooms" && init?.method === "POST") {
            return new Response(
              JSON.stringify({ id: "cls-defer-empty", title: "Empty Transcript" }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          if (path === "/api/gemini/transcribe") {
            return new Response(JSON.stringify({ text: "   " }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        };

        const res = await runRecordsMediaImport({
          file: env.file,
          title: "Empty Transcript",
          settings: { ...baseImportSettings, retainLocalAudio: true },
          retainLocalAudio: true,
          signal: new AbortController().signal,
          onProgress: () => {},
          journal,
          audioStore: mock.store,
        });
        assert.equal(res.phase, "completed");
        assert.equal(mock.savedBlobs.length, 0, "empty transcript must not call saveMediaBlob");
        assert.equal(mock.updatedDurations.length, 0);
      } finally {
        env.restore();
      }
    }

    // 4. Multi-chunk import: chunk 0 empty, chunk 1 + chunk 2 non-empty -> saveMediaBlob called once on chunk 1
    // Also verify quota/limit warning propagation via onAudioWarning
    {
      const env = createFakeAudioEnv(65); // 3 chunks
      const warnings = [];
      const mock = makeMockAudioStore(() => ({
        ok: false,
        reason: "quota",
        message: "浏览器本地存储空间不足。",
      }));
      let transcribeCalls = 0;
      let savedBeforeFirstTranscript = false;
      try {
        globalThis.fetch = async (url, init) => {
          const path = String(url);
          if (path === "/api/classrooms" && init?.method === "POST") {
            return new Response(
              JSON.stringify({ id: "cls-defer-multi", title: "Multi Chunk" }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          if (path === "/api/gemini/transcribe") {
            transcribeCalls++;
            if (transcribeCalls === 1) {
              if (mock.savedBlobs.length > 0) savedBeforeFirstTranscript = true;
              return new Response(JSON.stringify({ text: "   " }), {
                status: 200,
                headers: { "Content-Type": "application/json" },
              });
            }
            if (transcribeCalls === 2) {
              if (mock.savedBlobs.length > 0) savedBeforeFirstTranscript = true;
            }
            return new Response(
              JSON.stringify({ text: `Chunk ${transcribeCalls} transcript sentence.` }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          if (path === "/api/translate") {
            return new Response(JSON.stringify({ translation: "译文句子。" }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          if (path === "/api/translate/segments") {
            const body = JSON.parse(init.body);
            const groups = (body.fragments || []).map((f) => ({
              ids: [f.id],
              translation: "译文句子。",
            }));
            return new Response(JSON.stringify({ groups }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        };

        const res = await runRecordsMediaImport({
          file: env.file,
          title: "Multi Chunk",
          settings: { ...baseImportSettings, retainLocalAudio: true },
          retainLocalAudio: true,
          signal: new AbortController().signal,
          onProgress: () => {},
          onAudioWarning: (msg) => warnings.push(msg),
          journal,
          audioStore: mock.store,
        });
        assert.equal(res.phase, "completed");
        assert.equal(savedBeforeFirstTranscript, false, "saveMediaBlob must not fire before first non-empty chunk");
        assert.equal(mock.savedBlobs.length, 1, "saveMediaBlob must run at most once per import session");
        assert.deepEqual(warnings, ["浏览器本地存储空间不足。"]);
        assert.equal(mock.updatedDurations.length, 0, "failed saveMediaBlob must not call updateSessionDuration");
      } finally {
        env.restore();
      }
    }

    // 5. Partial import: chunk 0 produces a segment, chunk 1 aborts -> audio blob is still persisted
    {
      const env = makeTwoChunkEnv();
      const mock = makeMockAudioStore();
      const abort = new AbortController();
      let transcribeCalls = 0;
      let resolveChunk0Produced;
      const chunk0Produced = new Promise((resolve) => {
        resolveChunk0Produced = resolve;
      });
      try {
        globalThis.fetch = async (url, init) => {
          const path = String(url);
          if (path === "/api/classrooms" && init?.method === "POST") {
            return new Response(
              JSON.stringify({ id: "cls-defer-partial", title: "Partial Import" }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          if (path === "/api/gemini/transcribe") {
            transcribeCalls++;
            if (transcribeCalls === 1) {
              return new Response(
                JSON.stringify({ text: "First chunk succeeded." }),
                { status: 200, headers: { "Content-Type": "application/json" } },
              );
            }
            await chunk0Produced;
            abort.abort();
            const err = new Error("Aborted on chunk 2");
            err.name = "AbortError";
            throw err;
          }
          if (path === "/api/translate") {
            return new Response(JSON.stringify({ translation: "第一段成功。" }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        };

        const res = await runRecordsMediaImport({
          file: env.file,
          title: "Partial Import",
          settings: { ...baseImportSettings, retainLocalAudio: true },
          retainLocalAudio: true,
          signal: abort.signal,
          onProgress: (ev) => {
            if ((ev.transcribedSegments ?? 0) > 0) {
              resolveChunk0Produced();
            }
          },
          journal,
          audioStore: mock.store,
        });
        assert.equal(res.phase, "cancelled");
        assert.equal(mock.savedBlobs.length, 1, "partial import with transcribed segments must keep audio blob");
        assert.equal(mock.savedBlobs[0].classroomId, "cls-defer-partial");
      } finally {
        env.restore();
      }
    }
  } finally {
    journal.close();
    globalThis.fetch = origFetch;
  }
});

test("failed append import leaves 60s classroom audio unchanged, classroom delete clears audio, and hooks/use-classroom.ts + app/records/page.tsx wire cleanup", async () => {
  const timelineUrl = asModule(await compile("../lib/audio-timeline.ts"));
  const idbHelpersUrl = asModule(await compile("../lib/idb-helpers.ts"));
  const audioStoreUrl = asModule(
    (await compile("../lib/audio-store.ts"))
      .replace('from "./idb-helpers"', "from " + JSON.stringify(idbHelpersUrl))
      .replace('from "./audio-timeline"', "from " + JSON.stringify(timelineUrl)),
  );
  const [{ createMemoryAudioStore }, { retainedAudioTimelineEndMs }] =
    await Promise.all([import(audioStoreUrl), import(timelineUrl)]);

  // 1. Seed a 60-second classroom recording in memory audio store
  const store = createMemoryAudioStore();
  const classroomId = "cls-append-60s";
  const baselineBlob = new Blob([new Uint8Array(48_000)], { type: "audio/webm" });
  const seedRes = await store.appendLiveChunk({
    classroomId,
    sessionIndex: 0,
    blob: baselineBlob,
    mimeType: "audio/webm",
    timelineStartMs: 0,
    timelineEndMs: 60_000,
    audioStartMs: 0,
    durationMs: 60_000,
  });
  assert.equal(seedRes.ok, true);
  const beforeMeta = await store.getAudioMetadata(classroomId);
  assert.ok(beforeMeta);
  assert.equal(beforeMeta.totalBytes, 48_000);
  assert.equal(beforeMeta.durationMs, 60_000);
  assert.equal(retainedAudioTimelineEndMs(beforeMeta.timelineSegments), 60_000);

  // 2. Simulate failed 1 MB, 30-minute append import via runChunkedMediaImport using the deferred-retention pattern
  const appendFile = new Blob([new Uint8Array(1_048_576)], { type: "audio/mpeg" });
  Object.defineProperty(appendFile, "name", { value: "append-30m.mp3" });
  let saveCalls = 0;
  let updateDurationCalls = 0;

  await assert.rejects(
    () =>
      runChunkedMediaImport({
        file: appendFile,
        signal: new AbortController().signal,
        onProgress: () => {},
        decode: async () => ({
          pcm: new Int16Array(16_000 * 60),
          sampleRate: 16_000,
          durationSeconds: 1800,
        }),
        slice: () => [
          { index: 0, offsetMs: 0, pcm: new Int16Array(16_000 * 30) },
        ],
        transcribeChunk: async () => {
          throw new Error("Chunk 0 transcription error");
        },
        setup: async ({ getDurationSeconds }) => {
          const retainedAudioEndMs = await store
            .getAudioMetadata(classroomId)
            .then((meta) =>
              meta ? retainedAudioTimelineEndMs(meta.timelineSegments) : 0,
            );
          let savedAudioDurationMs = 0;
          let retainedSessionIndex = null;
          let audioRetentionOp = null;
          const startAudioRetention = () => {
            if (audioRetentionOp) return;
            saveCalls++;
            savedAudioDurationMs = Math.max(
              0,
              Math.round((getDurationSeconds() ?? 0) * 1000),
            );
            audioRetentionOp = store
              .saveMediaBlob({
                classroomId,
                blob: appendFile,
                source: "import",
                fileName: "append-30m.mp3",
                mimeType: "audio/mpeg",
                durationMs: savedAudioDurationMs,
                timelineStartMs: retainedAudioEndMs,
                append: true,
              })
              .then((res) => {
                if (res.ok) retainedSessionIndex = res.sessionIndex ?? 0;
              });
          };
          return {
            classroomId,
            transcribeConfig: { geminiKey: "k", chunkModel: "gemini-2.5-flash" },
            onChunkTranscript: ({ text }) => {
              if (!text.trim()) return;
              startAudioRetention();
            },
            hasImportedSegments: () => false,
            getCounts: () => ({
              savedSegments: 0,
              queuedSegments: 0,
              failedTranslations: 0,
              transcribedSegments: 0,
            }),
            isPartial: () => false,
            finishTranslation: async () => {},
            drainSaves: async () => {},
            disposeTranslator: () => {},
            cleanup: async () => {
              if (!audioRetentionOp) return;
              await audioRetentionOp;
              if (retainedSessionIndex !== null) {
                const finalDurationMs = Math.max(
                  0,
                  Math.round((getDurationSeconds() ?? 0) * 1000),
                );
                if (finalDurationMs > savedAudioDurationMs) {
                  updateDurationCalls++;
                  await store.updateSessionDuration(
                    classroomId,
                    retainedSessionIndex,
                    finalDurationMs,
                  );
                }
              }
            },
          };
        },
      }),
    /Chunk 0 transcription error/,
  );

  assert.equal(saveCalls, 0);
  assert.equal(updateDurationCalls, 0);
  const afterMeta = await store.getAudioMetadata(classroomId);
  assert.ok(afterMeta);
  assert.equal(afterMeta.totalBytes, 48_000, "failed append must leave totalBytes unchanged");
  assert.equal(afterMeta.durationMs, 60_000, "failed append must leave durationMs unchanged");
  assert.equal(
    retainedAudioTimelineEndMs(afterMeta.timelineSegments),
    60_000,
    "failed append must leave retainedAudioTimelineEndMs unchanged",
  );

  // 3. Deleting classroom audio clears metadata completely
  await store.deleteClassroomAudio(classroomId);
  assert.equal(await store.getAudioMetadata(classroomId), null);
  assert.equal(await store.getClassroomAudio(classroomId), null);

  // 4. Verify real source wiring in hooks/use-classroom.ts and app/records/page.tsx
  const [useClassroomSrc, recordsPageSrc] = await Promise.all([
    readFile(new URL("../hooks/use-classroom.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/records/page.tsx", import.meta.url), "utf8"),
  ]);

  // hooks/use-classroom.ts defers saveMediaBlob behind startAudioRetention() called inside onChunkTranscript
  const setupToChunkIdx = useClassroomSrc.indexOf("const startAudioRetention = () => {");
  assert.ok(setupToChunkIdx > 0, "hooks/use-classroom.ts must define startAudioRetention");
  assert.match(
    useClassroomSrc,
    /const startAudioRetention = \(\) => \{\s*if \(!audioStore \|\| audioRetentionOp\) return;/,
    "hooks/use-classroom.ts must guard startAudioRetention to run at most once",
  );
  assert.match(
    useClassroomSrc,
    /splitFinalizedUtterance\(text, nextOffset\)[\s\S]*?if \(!parts\.length\) return;\s*startAudioRetention\(\);/,
    "hooks/use-classroom.ts must trigger startAudioRetention lazily on first non-empty transcript",
  );
  assert.match(
    useClassroomSrc,
    /cleanup: async \(\) => \{\s*if \(!audioRetentionOp\) return;\s*await audioRetentionOp;/,
    "hooks/use-classroom.ts cleanup must skip awaiting audio write and updateSessionDuration when not triggered",
  );

  // app/records/page.tsx uses trashClassroomAndClearLocalAudio after DELETE and surfaces retryable cleanup failure
  assert.match(
    recordsPageSrc,
    /trashClassroomAndClearLocalAudio[\s\S]*?from "@\/lib\/audio-store";/,
    "app/records/page.tsx must import trashClassroomAndClearLocalAudio from @/lib/audio-store",
  );
  assert.match(
    recordsPageSrc,
    /trashClassroomAndClearLocalAudio\([\s\S]*?DELETE[\s\S]*?audioStore:\s*getClassroomAudioStore\(\)/,
    "app/records/page.tsx must invoke trashClassroomAndClearLocalAudio with DELETE and getClassroomAudioStore()",
  );
  assert.match(
    recordsPageSrc,
    /retryLocalAudioCleanup\([\s\S]*?重试清理本地音频/,
    "app/records/page.tsx must expose a retry action for failed local audio cleanup",
  );
  assert.match(
    recordsPageSrc,
    /清除该课堂的本地音频[\s\S]*?原文、译文、笔记和总结仍保留，可以在回收站恢复/,
    "app/records/page.tsx Trash confirmation must explain local audio removal and restorable transcript/notes/summaries",
  );
});

test("runRecordsMediaImport reconciles uncovered untranslated rows on cancel and excludes translation_group continuations", async () => {
  const {
    runRecordsMediaImport,
    createSegmentJournal,
    applyReloadTranslationErrors,
  } = await loadRecordsMediaImport();
  const origFetch = globalThis.fetch;
  // 40s -> 3 chunks (0s, 17s, 34s)
  const env = createFakeAudioEnv(40);
  const journal = createSegmentJournal(null);

  try {
    const controller = new AbortController();
    const events = [];
    const savedById = new Map();
    const savedOrder = [];
    let transcribeCalls = 0;
    let refineCommitted = false;
    let resolveRefineCommitted;
    const refineCommittedPromise = new Promise((resolve) => {
      resolveRefineCommitted = resolve;
    });
    let chunk3SavedAcked = false;
    let chunk3TranslateStarted = false;
    const maybeAbort = () => {
      if (chunk3SavedAcked && chunk3TranslateStarted && !controller.signal.aborted) {
        controller.abort();
      }
    };

    globalThis.fetch = async (url, init) => {
      const path = String(url);
      if (path === "/api/classrooms" && init?.method === "POST") {
        return new Response(
          JSON.stringify({ id: "cls-rec-cancel-reconcile", title: "Cancel Reconcile" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/gemini/transcribe") {
        transcribeCalls++;
        if (transcribeCalls === 1) {
          return new Response(
            JSON.stringify({ text: "Although the gradient converges," }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (transcribeCalls === 2) {
          return new Response(
            JSON.stringify({ text: "we still need a bounded step size." }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        // Wait until chunks 1 & 2 are refined into a multi-row translation_group.
        await refineCommittedPromise;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return new Response(
          JSON.stringify({ text: "Chunk three remains untranslated when cancelled." }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/classrooms/cls-rec-cancel-reconcile/segments") {
        const payload = JSON.parse(init.body);
        for (const seg of payload.segments) {
          if (!savedById.has(seg.id)) savedOrder.push(seg.id);
          savedById.set(seg.id, seg);
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path === "/api/translate") {
        const body = JSON.parse(init.body);
        if (body.text.includes("Chunk three")) {
          chunk3TranslateStarted = true;
          queueMicrotask(maybeAbort);
          return await new Promise((_resolve, reject) => {
            const onAbort = () =>
              reject(new DOMException("The operation was aborted.", "AbortError"));
            if (init?.signal?.aborted) {
              onAbort();
              return;
            }
            init?.signal?.addEventListener("abort", onAbort, { once: true });
          });
        }
        return new Response(
          JSON.stringify({ translation: `初译：${body.text}` }),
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
                translation: "虽然梯度收敛，但我们仍需要有界步长。",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/classrooms/cls-rec-cancel-reconcile/refine") {
        const body = JSON.parse(init.body);
        for (const group of body.groups) {
          const [leaderId, ...restIds] = group.ids;
          const leader = savedById.get(leaderId);
          if (leader) {
            savedById.set(leaderId, {
              ...leader,
              chinese: group.translation,
              translation_group: group.ids,
            });
          }
          for (const id of restIds) {
            const row = savedById.get(id);
            if (row) {
              savedById.set(id, {
                ...row,
                chinese: "",
                translation_group: [],
              });
            }
          }
        }
        refineCommitted = true;
        resolveRefineCommitted();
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
      title: "Cancel Reconcile",
      settings: baseImportSettings,
      signal: controller.signal,
      onProgress: (ev) => {
        events.push(ev);
        if (ev.savedSegments === 3) {
          chunk3SavedAcked = true;
          maybeAbort();
        }
      },
      journal,
      saveRetry: fastSaveRetry,
    });

    assert.equal(refineCommitted, true, "expected chunks 1 and 2 to refine into a multi-row group");
    assert.equal(result.phase, "cancelled");
    assert.equal(result.cancelled, true);
    assert.equal(result.savedSegments, 3);

    const persistedRows = savedOrder.map((id) => savedById.get(id));
    const reloaded = applyReloadTranslationErrors(persistedRows);
    const expectedFailed = reloaded.filter((row) => row.translationError).length;
    assert.equal(
      expectedFailed,
      1,
      "only chunk 3 should be flagged; chunk 2 continuation is covered by chunk 1 leader",
    );
    assert.equal(
      result.failedTranslations,
      expectedFailed,
      "cancelled import failedTranslations must match applyReloadTranslationErrors",
    );
    const finalEvent = events.at(-1);
    assert.equal(finalEvent?.phase, "cancelled");
    assert.equal(finalEvent?.failedTranslations, expectedFailed);
  } finally {
    journal.close();
    globalThis.fetch = origFetch;
    env.restore();
  }
});

test("runRecordsMediaImport disposes translator and reconciles untranslated rows before terminal error counts", async () => {
  const {
    runRecordsMediaImport,
    createSegmentJournal,
    applyReloadTranslationErrors,
  } = await loadRecordsMediaImport();
  const origFetch = globalThis.fetch;
  // 24s -> 2 chunks (0s, 17s)
  const env = createFakeAudioEnv(24);
  const journal = createSegmentJournal(null);

  try {
    const events = [];
    const savedById = new Map();
    const savedOrder = [];
    let transcribeCalls = 0;
    let segmentPosts = 0;
    let releaseLateTranslate;
    let resolveReadyForChunk2Error;
    let chunk1Saved = false;
    let chunk1TranslateStarted = false;
    const readyForChunk2Error = new Promise((resolve) => {
      resolveReadyForChunk2Error = resolve;
    });
    const maybeUnblockChunk2 = () => {
      if (chunk1Saved && chunk1TranslateStarted) {
        resolveReadyForChunk2Error();
      }
    };

    globalThis.fetch = async (url, init) => {
      const path = String(url);
      if (path === "/api/classrooms" && init?.method === "POST") {
        return new Response(
          JSON.stringify({ id: "cls-rec-err-reconcile", title: "Error Reconcile" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/gemini/transcribe") {
        transcribeCalls++;
        if (transcribeCalls === 1) {
          return new Response(
            JSON.stringify({ text: "Chunk one stays untranslated when chunk two fails." }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        await readyForChunk2Error;
        return new Response(
          JSON.stringify({ error: "Invalid audio payload on chunk 2" }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/classrooms/cls-rec-err-reconcile/segments") {
        segmentPosts++;
        const payload = JSON.parse(init.body);
        for (const seg of payload.segments) {
          if (!savedById.has(seg.id)) savedOrder.push(seg.id);
          savedById.set(seg.id, seg);
        }
        chunk1Saved = true;
        maybeUnblockChunk2();
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path === "/api/translate") {
        chunk1TranslateStarted = true;
        maybeUnblockChunk2();
        return await new Promise((resolve) => {
          releaseLateTranslate = () =>
            resolve(
              new Response(JSON.stringify({ translation: "迟到的译文" }), {
                status: 200,
                headers: { "Content-Type": "application/json" },
              }),
            );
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
          title: "Error Reconcile",
          settings: baseImportSettings,
          signal: new AbortController().signal,
          onProgress: (ev) => events.push(ev),
          journal,
          saveRetry: fastSaveRetry,
        }),
      /Invalid audio payload on chunk 2/,
    );

    // Even if the in-flight translation resolves after fatal error, disposeTranslator must ignore it.
    releaseLateTranslate?.();
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.equal(transcribeCalls, 2);
    assert.equal(
      segmentPosts,
      1,
      "late translation after disposeTranslator on error must not enqueue another segment save",
    );
    const persistedRows = savedOrder.map((id) => savedById.get(id));
    const expectedFailed = applyReloadTranslationErrors(persistedRows).filter(
      (row) => row.translationError,
    ).length;
    assert.equal(expectedFailed, 1);

    const finalEvent = events.at(-1);
    assert.equal(finalEvent?.phase, "error");
    assert.equal(finalEvent?.savedSegments, 1);
    assert.equal(finalEvent?.queuedSegments, 0);
    assert.equal(finalEvent?.unpersistedSegments, 0);
    assert.equal(
      finalEvent?.failedTranslations,
      expectedFailed,
      "terminal error event must report failedTranslations matching applyReloadTranslationErrors",
    );
  } finally {
    journal.close();
    globalThis.fetch = origFetch;
    env.restore();
  }
});

test("runRecordsMediaImport excludes unpersistedSegmentIds from failedTranslations to avoid double counting", async () => {
  const { runRecordsMediaImport } = await loadRecordsMediaImport();
  const origFetch = globalThis.fetch;
  const origIndexedDB = globalThis.indexedDB;
  // 24s -> 2 chunks (0s, 17s)
  const env = createFakeAudioEnv(24);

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

    const events = [];
    let transcribeCalls = 0;
    let segmentSaveAttempted = false;
    let resolveSaveAttempted;
    const saveAttemptedPromise = new Promise((resolve) => {
      resolveSaveAttempted = resolve;
    });

    globalThis.fetch = async (url, init) => {
      const path = String(url);
      if (path === "/api/classrooms" && init?.method === "POST") {
        return new Response(
          JSON.stringify({ id: "cls-rec-unpersisted-nodup", title: "Unpersisted No Dup" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/gemini/transcribe") {
        transcribeCalls++;
        if (transcribeCalls === 1) {
          return new Response(
            JSON.stringify({ text: "Unpersisted segment must not also count as failed translation." }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        await saveAttemptedPromise;
        return new Response(
          JSON.stringify({ error: "Invalid audio payload on chunk 2" }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/classrooms/cls-rec-unpersisted-nodup/segments") {
        segmentSaveAttempted = true;
        resolveSaveAttempted();
        return new Response(JSON.stringify({ error: "persistent 503" }), {
          status: 503,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path === "/api/translate") {
        return await new Promise((_resolve, reject) => {
          const onAbort = () =>
            reject(new DOMException("The operation was aborted.", "AbortError"));
          if (init?.signal?.aborted) {
            onAbort();
            return;
          }
          init?.signal?.addEventListener("abort", onAbort, { once: true });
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
          title: "Unpersisted No Dup",
          settings: baseImportSettings,
          signal: new AbortController().signal,
          onProgress: (ev) => events.push(ev),
          saveRetry: {
            maxAttempts: 1,
            baseDelayMs: 2,
            maxDelayMs: 2,
            flushIntervalMs: 60_000,
          },
        }),
      /Invalid audio payload on chunk 2/,
    );

    assert.equal(segmentSaveAttempted, true);
    const finalEvent = events.at(-1);
    assert.equal(finalEvent?.phase, "error");
    assert.equal(finalEvent?.savedSegments, 0);
    assert.equal(finalEvent?.queuedSegments, 0);
    assert.equal(finalEvent?.unpersistedSegments, 1);
    assert.equal(
      finalEvent?.failedTranslations,
      0,
      "unpersisted segments must not be double-counted in failedTranslations",
    );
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

test("MP4 channelConfiguration=0/unmapped blocks >64 KiB fallback, allows <=64 KiB fallback, preserves QT v2, and maps AAC configs 11/12/14", async () => {
  const { probeMediaDuration, openMp4Demuxer, scanContainerDecodedBounds } =
    await import(demuxerUrl);

  const timescale = 48000;
  const makeAsc = (channelConfig) =>
    new Uint8Array([0x11, 0x80 | ((channelConfig & 0x0f) << 3)]);

  const buildMp4 = ({
    ascBytes,
    stsdChannels = 2,
    totalPackets = 10,
    payloadBytesPerPacket = 4,
    v2Channels,
  }) => {
    const ftyp = makeBox(
      "ftyp",
      new TextEncoder().encode("iso5\x00\x00\x02\x00iso5iso6mp41"),
    );

    const mvhdBody = new Uint8Array(96);
    const mvhdView = new DataView(mvhdBody.buffer);
    mvhdView.setUint32(8, 1000, false);
    mvhdView.setUint32(12, Math.round((totalPackets * 1024 * 1000) / timescale), false);
    const mvhd = makeFullBox("mvhd", 0, 0, mvhdBody);

    const tkhdBody = new Uint8Array(80);
    new DataView(tkhdBody.buffer).setUint32(8, 1, false);
    const tkhd = makeFullBox("tkhd", 0, 3, tkhdBody);

    const mdhdBody = new Uint8Array(20);
    const mdhdView = new DataView(mdhdBody.buffer);
    mdhdView.setUint32(8, timescale, false);
    mdhdView.setUint32(12, totalPackets * 1024, false);
    const mdhd = makeFullBox("mdhd", 0, 0, mdhdBody);

    const hdlrBody = new Uint8Array(25);
    hdlrBody.set(new TextEncoder().encode("soun"), 4);
    const hdlr = makeFullBox("hdlr", 0, 0, hdlrBody);

    const dsi = new Uint8Array([0x05, ascBytes.length, ...ascBytes]);
    const dcdBody = new Uint8Array(13);
    dcdBody[0] = 0x40;
    const dcd = joinBytes(
      new Uint8Array([0x04, dcdBody.length + dsi.length]),
      dcdBody,
      dsi,
    );
    const esDesc = joinBytes(
      new Uint8Array([0x03, 3 + dcd.length, 0x00, 0x01, 0x00]),
      dcd,
    );
    const esds = makeFullBox("esds", 0, 0, esDesc);

    let entryHdr;
    if (v2Channels !== undefined) {
      entryHdr = new Uint8Array(64); // 72 - 8 box header = 64 bytes for QT v2 AudioSampleEntry
      const entryView = new DataView(entryHdr.buffer);
      entryView.setUint16(6, 1, false);
      entryView.setUint16(8, 2, false); // version = 2
      entryView.setUint16(16, 3, false); // always 3 in QT v2
      entryView.setUint16(18, 16, false);
      entryView.setUint32(24, 0x00010000, false);
      entryView.setUint32(28, 72, false); // sizeOfStructOnly = 72
      entryView.setFloat64(32, timescale, false); // audioSampleRate
      entryView.setUint32(40, v2Channels, false); // numAudioChannels
    } else {
      entryHdr = new Uint8Array(28);
      const entryView = new DataView(entryHdr.buffer);
      entryView.setUint16(6, 1, false);
      entryView.setUint16(16, stsdChannels, false);
      entryView.setUint16(18, 16, false);
      entryView.setUint32(24, timescale << 16, false);
    }
    const stsd = makeFullBox(
      "stsd",
      0,
      0,
      new Uint8Array([0, 0, 0, 1]),
      makeBox("mp4a", entryHdr, esds),
    );

    const sttsBody = new Uint8Array(12);
    const sttsView = new DataView(sttsBody.buffer);
    sttsView.setUint32(0, 1, false);
    sttsView.setUint32(4, totalPackets, false);
    sttsView.setUint32(8, 1024, false);
    const stts = makeFullBox("stts", 0, 0, sttsBody);

    const stscBody = new Uint8Array(16);
    const stscView = new DataView(stscBody.buffer);
    stscView.setUint32(0, 1, false);
    stscView.setUint32(4, 1, false);
    stscView.setUint32(8, totalPackets, false);
    stscView.setUint32(12, 1, false);
    const stsc = makeFullBox("stsc", 0, 0, stscBody);

    const stszBody = new Uint8Array(8);
    const stszView = new DataView(stszBody.buffer);
    stszView.setUint32(0, payloadBytesPerPacket, false);
    stszView.setUint32(4, totalPackets, false);
    const stsz = makeFullBox("stsz", 0, 0, stszBody);

    const buildMoov = (chunkOffset) => {
      const stcoBody = new Uint8Array(8);
      const stcoView = new DataView(stcoBody.buffer);
      stcoView.setUint32(0, 1, false);
      stcoView.setUint32(4, chunkOffset, false);
      const stco = makeFullBox("stco", 0, 0, stcoBody);
      const stbl = makeBox("stbl", stsd, stts, stsc, stsz, stco);
      const minf = makeBox("minf", stbl);
      const mdia = makeBox("mdia", mdhd, hdlr, minf);
      const trak = makeBox("trak", tkhd, mdia);
      return makeBox("moov", mvhd, trak);
    };

    const dummyMoov = buildMoov(0);
    const mdatOffset = ftyp.length + dummyMoov.length + 8;
    const moov = buildMoov(mdatOffset);
    const mdat = makeBox("mdat", new Uint8Array(totalPackets * payloadBytesPerPacket));
    return joinBytes(ftyp, moov, mdat);
  };

  const makeMockFile = (name, bytes) => {
    let arrayBufferCalls = 0;
    const file = {
      name,
      type: "audio/mp4",
      size: bytes.length,
      slice(start = 0, end = bytes.length) {
        const sub = bytes.slice(start, end);
        return { async arrayBuffer() { return sub.buffer; } };
      },
      async arrayBuffer() {
        arrayBufferCalls++;
        return bytes.slice().buffer;
      },
    };
    return { file, getArrayBufferCalls: () => arrayBufferCalls };
  };

  // 1. Large (>64 KiB) 480.02s 48 kHz MP4 with channelConfiguration=0 (in-band PCE)
  const pceLargeBytes = buildMp4({
    ascBytes: makeAsc(0),
    stsdChannels: 2,
    totalPackets: 22501, // 480.021333s -> 90,004 byte mdat (> 64 KiB)
    payloadBytesPerPacket: 4,
  });
  assert.ok(pceLargeBytes.length > 64 * 1024);
  const pceLarge = makeMockFile("pce-large.mp4", pceLargeBytes);
  const pceDemuxer = await openMp4Demuxer(pceLarge.file);
  assert.ok(pceDemuxer);
  assert.equal(pceDemuxer.config.channelCountVerified, false);

  const pceBounds = await scanContainerDecodedBounds(pceLarge.file, {
    maxFloat32Bytes: MAX_FALLBACK_DECODED_PCM_BYTES,
    outputSampleRate: 48000,
  });
  assert.equal(
    pceBounds,
    null,
    "scanContainerDecodedBounds must return null when channelCountVerified is false",
  );

  let pceDecodeCalls = 0;
  await assert.rejects(
    () =>
      decodeAndResampleMedia(pceLarge.file, {
        disableHtmlAudioFallback: true,
        AudioContextCtor: class {
          sampleRate = 48000;
          async decodeAudioData() {
            pceDecodeCalls++;
            throw new Error("decodeAudioData() must not be called for >64 KiB PCE MP4");
          }
          async close() {}
        },
        OfflineAudioContextCtor: class {},
      }),
    /内存/,
  );
  assert.equal(pceLarge.getArrayBufferCalls(), 0);
  assert.equal(pceDecodeCalls, 0);

  // 2. Small (<=64 KiB) channelConfiguration=0 MP4 still decodes on fallback
  const pceSmallBytes = buildMp4({
    ascBytes: makeAsc(0),
    stsdChannels: 2,
    totalPackets: 10,
    payloadBytesPerPacket: 4,
  });
  assert.ok(pceSmallBytes.length <= 64 * 1024);
  const pceSmall = makeMockFile("pce-small.mp4", pceSmallBytes);
  let smallDecodeCalls = 0;
  const decodedSmall = await decodeAndResampleMedia(pceSmall.file, {
    disableHtmlAudioFallback: true,
    AudioContextCtor: class {
      sampleRate = 48000;
      async decodeAudioData() {
        smallDecodeCalls++;
        return {
          duration: 0.25,
          length: 4000,
          sampleRate: 16000,
          numberOfChannels: 1,
          getChannelData: () => new Float32Array(4000),
        };
      }
      async close() {}
    },
    OfflineAudioContextCtor: class {
      constructor(channels, length, sampleRate) {
        this.channels = channels;
        this.length = length;
        this.sampleRate = sampleRate;
      }
      createBufferSource() {
        return { buffer: null, connect() {}, start() {} };
      }
      destination = {};
      async startRendering() {
        return {
          duration: this.length / this.sampleRate,
          length: this.length,
          sampleRate: this.sampleRate,
          numberOfChannels: 1,
          getChannelData: () => new Float32Array(this.length),
        };
      }
    },
  });
  assert.equal(pceSmall.getArrayBufferCalls(), 1);
  assert.equal(smallDecodeCalls, 1);
  assert.ok(decodedSmall.pcm.byteLength > 0);
  assert.ok(decodedSmall.sampleCount > 0);

  // 3. Unmapped channelConfiguration (8, 13) clears verification unless QT v2 v2Channels is present
  for (const unmappedCfg of [8, 13]) {
    const unmappedFile = makeMockFile(
      `unmapped-${unmappedCfg}.mp4`,
      buildMp4({ ascBytes: makeAsc(unmappedCfg), stsdChannels: 2 }),
    ).file;
    const probed = await probeMediaDuration(unmappedFile, { disableHtmlAudioFallback: true });
    assert.equal(probed.numberOfChannels, undefined);
    const demuxer = await openMp4Demuxer(unmappedFile);
    assert.ok(demuxer);
    assert.equal(demuxer.config.channelCountVerified, false);
  }

  const qtV2File = makeMockFile(
    "qtv2-pce.mp4",
    buildMp4({ ascBytes: makeAsc(0), v2Channels: 6 }),
  ).file;
  const qtV2Probed = await probeMediaDuration(qtV2File, { disableHtmlAudioFallback: true });
  assert.equal(qtV2Probed.numberOfChannels, 6);
  const qtV2Demuxer = await openMp4Demuxer(qtV2File);
  assert.ok(qtV2Demuxer);
  assert.equal(qtV2Demuxer.config.numberOfChannels, 6);
  assert.equal(qtV2Demuxer.config.channelCountVerified, true);

  // 4. AAC channel configurations 11 (6.1 -> 7ch), 12 (7.1 -> 8ch), and 14 (7.1 top -> 8ch)
  for (const [cfg, expectedChannels] of [
    [11, 7],
    [12, 8],
    [14, 8],
  ]) {
    const file = makeMockFile(
      `aac-cfg-${cfg}.mp4`,
      buildMp4({ ascBytes: makeAsc(cfg), stsdChannels: 2 }),
    ).file;
    const probed = await probeMediaDuration(file, { disableHtmlAudioFallback: true });
    assert.equal(
      probed.numberOfChannels,
      expectedChannels,
      `probeMediaDuration should map AAC channelConfiguration=${cfg} to ${expectedChannels} channels`,
    );
    const demuxer = await openMp4Demuxer(file);
    assert.ok(demuxer);
    assert.equal(demuxer.config.numberOfChannels, expectedChannels);
    assert.equal(demuxer.config.channelCountVerified, true);
  }
});

test("30-minute mono WebM omitting Audio.Channels (0x9F) defaults to 1 channel with and without OpusHead and honors OpusHead[9]", async () => {
  const { openWebmDemuxer, scanContainerDecodedBounds } = await import(demuxerUrl);

  const ebmlVint = (value) => {
    if (value < 0x7f) return new Uint8Array([0x80 | value]);
    if (value < 0x3fff) return new Uint8Array([0x40 | (value >> 8), value & 0xff]);
    if (value < 0x1fffff) {
      return new Uint8Array([0x20 | (value >> 16), (value >> 8) & 0xff, value & 0xff]);
    }
    return new Uint8Array([
      0x10 | (value >>> 24),
      (value >>> 16) & 0xff,
      (value >>> 8) & 0xff,
      value & 0xff,
    ]);
  };
  const ebmlElem = (idBytes, payload) =>
    joinBytes(new Uint8Array(idBytes), ebmlVint(payload.length), payload);

  const makeOpusHead = (channels) => {
    const buf = new Uint8Array(19);
    buf.set(new TextEncoder().encode("OpusHead"), 0);
    buf[8] = 1;
    buf[9] = channels;
    new DataView(buf.buffer).setUint32(12, 48000, true);
    return buf;
  };

  const buildWebm = ({ codecId = "A_OPUS", codecPrivate, explicitChannels, clusterCount = 180 }) => {
    const ebmlHeader = ebmlElem(
      [0x1a, 0x45, 0xdf, 0xa3],
      ebmlElem([0x42, 0x86], new Uint8Array([1])),
    );
    const info = ebmlElem(
      [0x15, 0x49, 0xa9, 0x66],
      ebmlElem([0x2a, 0xd7, 0xb1], new Uint8Array([0x0f, 0x42, 0x40])), // 1 ms ticks
    );
    const freqBuf = new Uint8Array(4);
    new DataView(freqBuf.buffer).setFloat32(0, 48000, false);
    const audioParts = [ebmlElem([0xb5], freqBuf)];
    if (explicitChannels !== undefined) {
      audioParts.push(ebmlElem([0x9f], new Uint8Array([explicitChannels])));
    }
    const trackParts = [
      ebmlElem([0xd7], new Uint8Array([1])),
      ebmlElem([0x83], new Uint8Array([2])),
      ebmlElem([0x86], new TextEncoder().encode(codecId)),
    ];
    if (codecPrivate !== undefined) {
      trackParts.push(ebmlElem([0x63, 0xa2], codecPrivate));
    }
    trackParts.push(ebmlElem([0xe1], joinBytes(...audioParts)));
    const tracks = ebmlElem([0x16, 0x54, 0xae, 0x6b], ebmlElem([0xae], joinBytes(...trackParts)));

    // Each cluster = 500 x 20ms Opus packets = 10s (180 clusters = 1800s = 30 min)
    const clusters = [];
    for (let c = 0; c < clusterCount; c++) {
      const clusterTimeMs = c * 10000;
      const tcElem = ebmlElem(
        [0xe7],
        new Uint8Array([
          (clusterTimeMs >>> 24) & 0xff,
          (clusterTimeMs >>> 16) & 0xff,
          (clusterTimeMs >>> 8) & 0xff,
          clusterTimeMs & 0xff,
        ]),
      );
      const blockCount = 500;
      const blockSize = 7;
      const body = new Uint8Array(tcElem.length + blockCount * blockSize);
      body.set(tcElem, 0);
      let pos = tcElem.length;
      for (let i = 0; i < blockCount; i++) {
        const relTc = i * 20;
        body[pos++] = 0xa3;
        body[pos++] = 0x85;
        body[pos++] = 0x81;
        body[pos++] = (relTc >> 8) & 0xff;
        body[pos++] = relTc & 0xff;
        body[pos++] = 0x80;
        body[pos++] = 0xf8; // 20ms 1-frame Opus TOC
      }
      clusters.push(ebmlElem([0x1f, 0x43, 0xb6, 0x75], body));
    }
    return joinBytes(
      ebmlHeader,
      ebmlElem([0x18, 0x53, 0x80, 0x67], joinBytes(info, tracks, ...clusters)),
    );
  };

  const toSliceFile = (name, bytes) => ({
    name,
    type: "audio/webm",
    size: bytes.length,
    slice(start = 0, end = bytes.length) {
      const sub = bytes.slice(start, end);
      return { async arrayBuffer() { return sub.buffer; } };
    },
  });

  // 1. 30-minute mono Opus WebM omitting 0x9F WITH OpusHead (ch=1)
  const monoWithHead = toSliceFile(
    "mono-30m-opushead.webm",
    buildWebm({ codecPrivate: makeOpusHead(1), clusterCount: 180 }),
  );
  const demuxWithHead = await openWebmDemuxer(monoWithHead);
  assert.ok(demuxWithHead);
  assert.equal(demuxWithHead.config.numberOfChannels, 1);
  const boundsWithHead = await scanContainerDecodedBounds(monoWithHead, {
    maxFloat32Bytes: MAX_FALLBACK_DECODED_PCM_BYTES,
    outputSampleRate: 48000,
  });
  assert.ok(boundsWithHead);
  assert.equal(boundsWithHead.exceeded, null);
  assert.equal(boundsWithHead.durationSeconds, 1800);
  assert.equal(boundsWithHead.float32Bytes, 1800 * 48000 * 1 * 4);

  // 2. 30-minute mono Opus WebM omitting 0x9F WITHOUT OpusHead (and with truncated/bad CodecPrivate)
  for (const [label, codecPrivate] of [
    ["omitted", undefined],
    ["truncated", new TextEncoder().encode("OpusHead\x01")], // 9 bytes (< 10)
    ["bad-magic", new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 1, 6])],
  ]) {
    const file = toSliceFile(
      `mono-30m-${label}.webm`,
      buildWebm({ codecPrivate, clusterCount: 180 }),
    );
    const demuxer = await openWebmDemuxer(file);
    assert.ok(demuxer);
    assert.equal(
      demuxer.config.numberOfChannels,
      1,
      `WebM omitting 0x9F with ${label} CodecPrivate must default to 1 channel`,
    );
    const bounds = await scanContainerDecodedBounds(file, {
      maxFloat32Bytes: MAX_FALLBACK_DECODED_PCM_BYTES,
      outputSampleRate: 48000,
    });
    assert.ok(bounds);
    assert.equal(bounds.exceeded, null);
    assert.equal(bounds.float32Bytes, 1800 * 48000 * 1 * 4);
  }

  // 3. OpusHead channel count takes precedence even when 0x9F is omitted or disagrees
  const opus6File = toSliceFile(
    "opus-6ch-no-0x9f.webm",
    buildWebm({ codecPrivate: makeOpusHead(6), clusterCount: 1 }),
  );
  const demuxOpus6 = await openWebmDemuxer(opus6File);
  assert.ok(demuxOpus6);
  assert.equal(demuxOpus6.config.numberOfChannels, 6);

  // 4. Vorbis WebM omitting 0x9F also defaults to 1 channel per RFC 9559
  const vorbisMonoFile = toSliceFile(
    "vorbis-mono-default.webm",
    buildWebm({ codecId: "A_VORBIS", clusterCount: 1 }),
  );
  const demuxVorbis = await openWebmDemuxer(vorbisMonoFile);
  assert.ok(demuxVorbis);
  assert.equal(demuxVorbis.config.numberOfChannels, 1);
});

test("runRecordsMediaImport invokes onAudioWarning once for quota, limit, error, unsupported, and rejected saveMediaBlob promises without blocking transcript import", async () => {
  const { runRecordsMediaImport, createSegmentJournal } =
    await loadRecordsMediaImport();
  const origFetch = globalThis.fetch;
  const env = createFakeAudioEnv(4);
  const journal = createSegmentJournal(null);

  const cases = [
    {
      label: "quota",
      saveMediaBlob: async () => ({
        ok: false,
        reason: "quota",
        message: "浏览器本地存储空间不足，未能保存本地音频。",
      }),
      expectedWarning: "浏览器本地存储空间不足，未能保存本地音频。",
    },
    {
      label: "limit",
      saveMediaBlob: async () => ({
        ok: false,
        reason: "limit",
        message: "文件超过本地音频存储上限（200 MB），未保存到本地播放器。",
      }),
      expectedWarning: "文件超过本地音频存储上限（200 MB），未保存到本地播放器。",
    },
    {
      label: "error",
      saveMediaBlob: async () => ({
        ok: false,
        reason: "error",
        message: "IndexedDB 写入事务中断。",
      }),
      expectedWarning: "IndexedDB 写入事务中断。",
    },
    {
      label: "unsupported",
      saveMediaBlob: async () => ({
        ok: false,
        reason: "unsupported",
        message: "当前浏览器环境不支持本地 IndexedDB 音频存储。",
      }),
      expectedWarning: "当前浏览器环境不支持本地 IndexedDB 音频存储。",
    },
    {
      label: "rejected-with-message",
      saveMediaBlob: async () => {
        throw new Error("IDB open failed unexpectedly");
      },
      expectedWarning: "IDB open failed unexpectedly",
    },
    {
      label: "rejected-empty-fallback",
      saveMediaBlob: async () => {
        throw new Error("");
      },
      expectedWarning: "本地音频保存失败，转写与笔记不受影响。",
    },
  ];

  try {
    let seq = 0;
    globalThis.fetch = async (url, init) => {
      const path = String(url);
      if (path === "/api/classrooms" && init?.method === "POST") {
        seq++;
        return new Response(
          JSON.stringify({ id: `cls-warn-${seq}`, title: "Audio Warning Test" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/gemini/transcribe") {
        return new Response(
          JSON.stringify({ text: "Audio warning test transcript segment." }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/translate") {
        return new Response(
          JSON.stringify({ translation: "音频警告测试转写片段。" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    for (const testCase of cases) {
      const warnings = [];
      const mockAudioStore = {
        async appendLiveChunk() {
          return { ok: true, totalBytes: 0, chunkIndex: 0 };
        },
        saveMediaBlob: testCase.saveMediaBlob,
        async updateSessionDuration() {},
        async getAudioMetadata() {
          return null;
        },
        async getClassroomAudio() {
          return null;
        },
        async deleteClassroomAudio() {},
        close() {},
      };

      const result = await runRecordsMediaImport({
        file: env.file,
        title: `Audio Warning (${testCase.label})`,
        settings: { ...baseImportSettings, retainLocalAudio: true },
        retainLocalAudio: true,
        signal: new AbortController().signal,
        onProgress: () => {},
        onAudioWarning: (msg) => warnings.push(msg),
        journal,
        audioStore: mockAudioStore,
      });

      assert.equal(
        result.phase,
        "completed",
        `transcript import must still complete for ${testCase.label}`,
      );
      assert.ok(
        result.savedSegments > 0,
        `segments must still persist for ${testCase.label}`,
      );
      assert.deepEqual(
        warnings,
        [testCase.expectedWarning],
        `expected onAudioWarning once for ${testCase.label}`,
      );
    }
  } finally {
    journal.close();
    globalThis.fetch = origFetch;
    env.restore();
  }
});

test("runRecordsMediaImport rolls back orphaned blobs when savedSegments and queuedSegments are both zero, preserves primary error if rollback fails, and keeps blobs + updates duration when segments are saved or queued", async () => {
  const { runRecordsMediaImport, createSegmentJournal } =
    await loadRecordsMediaImport();
  const timelineUrl = asModule(await compile("../lib/audio-timeline.ts"));
  const idbHelpersUrl = asModule(await compile("../lib/idb-helpers.ts"));
  const audioStoreUrl = asModule(
    (await compile("../lib/audio-store.ts"))
      .replace('from "./idb-helpers"', "from " + JSON.stringify(idbHelpersUrl))
      .replace('from "./audio-timeline"', "from " + JSON.stringify(timelineUrl)),
  );
  const { createMemoryAudioStore } = await import(audioStoreUrl);

  const origFetch = globalThis.fetch;
  const env = createFakeAudioEnv(4);

  try {
    // 1. Terminal segment save failure with zero saved and zero queued segments -> deleteClassroomAudio called, zero blobs remain
    {
      const memStore = createMemoryAudioStore();
      const deletedIds = [];
      const wrappedStore = {
        ...memStore,
        async deleteClassroomAudio(id) {
          deletedIds.push(id);
          return memStore.deleteClassroomAudio(id);
        },
      };

      globalThis.fetch = async (url, init) => {
        const path = String(url);
        if (path === "/api/classrooms" && init?.method === "POST") {
          return new Response(
            JSON.stringify({ id: "cls-orphan-1", title: "Orphan Rollback" }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (path === "/api/gemini/transcribe") {
          return new Response(
            JSON.stringify({ text: "Segment that fails to persist." }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (path.includes("/segments") && init?.method === "POST") {
          return new Response(JSON.stringify({ error: "D1 unavailable" }), {
            status: 503,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ translation: "译文" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      };

      await assert.rejects(
        () =>
          runRecordsMediaImport({
            file: env.file,
            title: "Orphan Rollback",
            settings: { ...baseImportSettings, retainLocalAudio: true },
            retainLocalAudio: true,
            signal: new AbortController().signal,
            onProgress: () => {},
            audioStore: wrappedStore,
            saveRetry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1 },
          }),
        /D1 unavailable|503/,
      );

      assert.deepEqual(
        deletedIds,
        ["cls-orphan-1"],
        "must call deleteClassroomAudio(classroomId) when savedSegments === 0 && queuedSegments === 0",
      );
      assert.equal(
        await memStore.getClassroomAudio("cls-orphan-1"),
        null,
        "must leave zero stored blobs in audio store after rollback",
      );
      assert.equal(
        await memStore.getAudioMetadata("cls-orphan-1"),
        null,
        "must leave zero audio metadata after rollback",
      );
      memStore.close();
    }

    // 2. Rollback failure must never mask the primary import error
    {
      let deleteAttempted = false;
      const failingCleanupStore = {
        async appendLiveChunk() {
          return { ok: true, totalBytes: 0, chunkIndex: 0 };
        },
        async saveMediaBlob(input) {
          return {
            ok: true,
            totalBytes: input.blob.size,
            chunkIndex: 0,
            sessionIndex: 0,
          };
        },
        async updateSessionDuration() {},
        async getAudioMetadata() {
          return null;
        },
        async getClassroomAudio() {
          return null;
        },
        async deleteClassroomAudio() {
          deleteAttempted = true;
          throw new Error("rollback IDB explosion");
        },
        close() {},
      };

      await assert.rejects(
        () =>
          runRecordsMediaImport({
            file: env.file,
            title: "Rollback Error Masking Guard",
            settings: { ...baseImportSettings, retainLocalAudio: true },
            retainLocalAudio: true,
            signal: new AbortController().signal,
            onProgress: () => {},
            audioStore: failingCleanupStore,
            saveRetry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1 },
          }),
        (err) => {
          assert.doesNotMatch(String(err?.message ?? err), /rollback IDB explosion/);
          assert.match(String(err?.message ?? err), /D1 unavailable|503/);
          return true;
        },
      );
      assert.equal(deleteAttempted, true);
    }

    // 3. When at least one segment is durably queued (savedSegments === 0, queuedSegments > 0), keep blob & update duration
    {
      const memStore = createMemoryAudioStore();
      const deletedIds = [];
      const updatedDurations = [];
      const wrappedStore = {
        ...memStore,
        async updateSessionDuration(classroomId, sessionIndex, durationMs) {
          updatedDurations.push({ classroomId, sessionIndex, durationMs });
          return memStore.updateSessionDuration(
            classroomId,
            sessionIndex,
            durationMs,
          );
        },
        async deleteClassroomAudio(id) {
          deletedIds.push(id);
          return memStore.deleteClassroomAudio(id);
        },
      };
      const durableJournal = createSegmentJournal(null);

      globalThis.fetch = async (url, init) => {
        const path = String(url);
        if (path === "/api/classrooms" && init?.method === "POST") {
          return new Response(
            JSON.stringify({ id: "cls-queued-1", title: "Queued Keep" }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (path === "/api/gemini/transcribe") {
          return new Response(
            JSON.stringify({ text: "Segment queued in durable journal." }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (path.includes("/segments") && init?.method === "POST") {
          return new Response(JSON.stringify({ error: "D1 temporary outage" }), {
            status: 503,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ translation: "暂存片段译文。" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      };

      const queuedResult = await runRecordsMediaImport({
        file: env.file,
        title: "Queued Keep",
        settings: { ...baseImportSettings, retainLocalAudio: true },
        retainLocalAudio: true,
        signal: new AbortController().signal,
        onProgress: () => {},
        journal: durableJournal,
        audioStore: wrappedStore,
        saveRetry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1 },
      });

      assert.equal(queuedResult.phase, "partial");
      assert.equal(queuedResult.savedSegments, 0);
      assert.ok(queuedResult.queuedSegments > 0);
      assert.deepEqual(
        deletedIds,
        [],
        "must not delete retained audio when queuedSegments > 0",
      );
      const loaded = await memStore.getClassroomAudio("cls-queued-1");
      assert.ok(loaded, "must keep saved audio blob when queuedSegments > 0");
      assert.ok(
        loaded.meta.durationMs > 0 || updatedDurations.length > 0,
        "must preserve or update session duration when blob is kept",
      );
      durableJournal.close();
      memStore.close();
    }
  } finally {
    globalThis.fetch = origFetch;
    env.restore();
  }
});

async function createUseClassroomImportHarness({
  classroomIdPrefix = "cls-uc-",
  classroomTitle = "UC Import",
  defaultFlushResult = { ok: true, quarantinedCount: 0 },
} = {}) {
  let activeAudioStore = null;
  let activeRunChunkedMediaImport = null;
  let activeFlushSegmentBatch = async () => defaultFlushResult;
  const ctxKey = `__ucHarness_${Math.random().toString(36).slice(2)}`;

  let states = [];
  let refs = [];
  let cursor = 0;
  let refCursor = 0;
  let runClassroomHook = null;

  const ctx = {
    states,
    refs,
    nextState: () => cursor++,
    nextRef: () => refCursor++,
    getAudioStore: () => activeAudioStore,
    runChunkedImport: (...args) => activeRunChunkedMediaImport(...args),
    flushSegmentBatch: (...args) => activeFlushSegmentBatch(...args),
  };
  globalThis[ctxKey] = ctx;

  const reactStubUrl = asModule(`
    export function useState(init) {
      const c = globalThis[${JSON.stringify(ctxKey)}];
      const idx = c.nextState();
      if (!(idx in c.states)) {
        c.states[idx] = typeof init === "function" ? init() : init;
      }
      const setState = (next) => {
        const prev = c.states[idx];
        c.states[idx] = typeof next === "function" ? next(prev) : next;
      };
      return [c.states[idx], setState];
    }
    export function useRef(init) {
      const c = globalThis[${JSON.stringify(ctxKey)}];
      const idx = c.nextRef();
      if (!(idx in c.refs)) {
        c.refs[idx] = { current: init };
      }
      return c.refs[idx];
    }
    export function useCallback(fn) { return fn; }
    export function useMemo(fn) { return fn(); }
    export function useEffect() {}
    export function useSyncExternalStore(_sub, getSnap) { return getSnap(); }
  `);
  const audioStoreStubUrl = asModule(`
    export function getClassroomAudioStore() { return globalThis[${JSON.stringify(ctxKey)}].getAudioStore(); }
    export function trashClassroomAndClearLocalAudio() { return Promise.resolve({ ok: true }); }
    export async function readAudioMetadataWithRetry(store, classroomId) {
      const meta = await store.getAudioMetadata?.(classroomId);
      return { ok: true, meta: meta ?? null };
    }
  `);
  const audioTimelineUrl = asModule(await compile("../lib/audio-timeline.ts"));
  const liveAudioRecorderStubUrl = asModule(`
    export class LiveAudioRecorder {
      start() { return false; }
      stop() { return Promise.resolve(); }
    }
  `);
  const clientStubUrl = asModule(`
    let seq = 0;
    export async function api(path, init) {
      if (path === "/api/classrooms" && init?.method === "POST") {
        seq++;
        return { id: ${JSON.stringify(classroomIdPrefix)} + seq, title: ${JSON.stringify(classroomTitle)}, notes: "", created_at: 1, updated_at: 1 };
      }
      return { ok: true };
    }
    export function computeResumeBase() { return 0; }
    export function downloadClassroom() {}
    export function downloadGroupedClassroomBackup() {}
    export function readFullClassroom() { return Promise.resolve(null); }
    export function refreshClassroomIfStale() { return Promise.resolve(null); }
    export function toRecoveryError(e, fallback) { return { message: e?.message || fallback, kind: "generic" }; }
    export function isAuthRecoveryError() { return false; }
    export class ApiError extends Error {}
  `);
  const exportRecoveryStubUrl = asModule(`
    export class ClassroomExportController {
      subscribe = () => () => {};
      getSnapshot = () => ({ exporting: false, error: null });
      setScope() {}
      begin() { return 1; }
      isCurrent() { return true; }
      cancel() {}
    }
  `);
  const notesHookStubUrl = asModule(`
    export function useNotesAutosave() {
      return {
        draft: "",
        dirty: false,
        saveState: "idle",
        localDraftState: "none",
        error: "",
        errorInfo: null,
        conflict: null,
        setDraft() {},
        saveNow: async () => true,
        flush: async () => true,
        discard() {},
        loadClassroom() {},
        syncFromServer() {},
        hasPendingWork: () => false,
        retryPending: async () => true,
      };
    }
  `);
  const localJournalStubUrl = asModule(`
    export const localJournal = {
      load: async () => [],
      save: async () => {},
      clear: async () => {},
      subscribe: () => () => {},
      getStorageState: () => ({ status: "idle", pendingCount: 0 }),
    };
  `);
  const segmentSyncStubUrl = asModule(await compile("../lib/segment-sync.ts"));
  const reauthStubUrl = asModule(`
    export function reauthenticateInline() { return Promise.resolve(false); }
  `);
  const failoverStubUrl = asModule(`
    export class GeminiFailoverController {
      reset() {}
      dispose() {}
    }
  `);
  const geminiLiveStubUrl = asModule(`
    export class GeminiLiveClient {
      connect() {}
      disconnect() {}
    }
    export const LIVE_MODEL = "gemini-live";
    export const LIVE_MODELS = [];
  `);
  const chunksStubUrl = asModule(`
    export const CHUNK_MODELS = [];
    export function wavBase64() { return ""; }
    export function transcribeChunk() { return Promise.resolve({ text: "" }); }
  `);
  const mediaImportStubUrl = asModule(`
    export function isAbortError(err) { return err?.name === "AbortError"; }
    export function runChunkedMediaImport(opts) {
      return globalThis[${JSON.stringify(ctxKey)}].runChunkedImport(opts);
    }
  `);
  const prefsStubUrl = asModule(`
    export function readConnectionSettings(_s, init) { return init; }
    export function saveConnectionSettings() {}
    export function clearConnectionSettings() {}
    export function translationKeys() { return []; }
    export function resolveMissingConnectionKeys() { return null; }
  `);
  const keyPoolStubUrl = asModule(`
    export class TranslationKeyPool {
      dispose() {}
    }
  `);
  const translationRequestStubUrl = asModule(`
    export function createTranslationCallbacks() {
      return { translateDraft: async () => "", translateRefinement: async () => ({}) };
    }
  `);
  const translationClientStubUrl = asModule(`
    export function requestTranslation() { return Promise.resolve(""); }
  `);
  const realSaveQueueUrl = asModule(await compile("../lib/save-queue.ts"));
  const saveQueueStubUrl = asModule(`
    export { quarantineQueuedSegment } from ${JSON.stringify(realSaveQueueUrl)};
    export function clampSegmentOffset(n) { return Math.max(0, Math.round(n)); }
    export function normalizeSegmentForSave(s) { return s; }
    export function flushSegmentBatch(opts) {
      return globalThis[${JSON.stringify(ctxKey)}].flushSegmentBatch(opts);
    }
    export async function drainSaves(_getQueue, flush) {
      return flush();
    }
  `);
  const segmentJournalStubUrl = asModule(`
    export function applyPendingSpeakerEdits(rows) { return rows; }
    export function collectRefinedSegmentIds() { return new Set(); }
    export function createSegmentJournal() {
      return {
        isDurable: async () => false,
        putPending: async () => false,
        ackPending: async () => {},
        ackPendingBatch: async () => {},
        quarantinePending: async () => true,
        deleteQuarantined: async () => {},
        deletePending: async () => {},
        listPending: async () => [],
        putPendingSpeaker: async () => {},
        ackPendingSpeaker: async () => {},
        listAllPendingSpeakers: async () => [],
        listPendingSpeakersForClassroom: async () => [],
        close() {},
      };
    }
    export function filterQuarantinedForClassroom(list) { return list; }
    export function findSupersededPendingEntries() { return []; }
    export function groupOrphanedQuarantined() { return []; }
    export function journalKey(c, id) { return c + ":" + id; }
    export function mergePendingSegments(rows) { return rows; }
  `);
  const syncScopeUrl = asModule(await compile("../lib/sync-scope.ts"));
  const translationConfigStubUrl = asModule(`
    export const DEEPSEEK_URL = "https://api.deepseek.com";
    export const TRANSLATION_MODELS = [];
    export const DEFAULT_TRANSLATION_MODEL = "deepseek-chat";
    export function translationStageOptions() { return {}; }
  `);
  const fastTranslationStubUrl = asModule(`
    export class FastTranslator {
      append() {}
      finish() { return Promise.resolve(); }
      dispose() {}
      flushNow() {}
      get pendingCount() { return 0; }
    }
    export function applyRefinement(rows) { return rows; }
    export function snapshotMatches() { return true; }
  `);
  const demoStubUrl = asModule(`
    export const DEMO_CLASSROOM = { id: "demo", title: "Demo", notes: "", created_at: 0, updated_at: 0 };
    export const DEMO_SEGMENTS = [];
    export const DEMO_ANALYSES = [];
  `);
  const segmentEditStubUrl = asModule(`
    export function applyLocalSegmentEdit(rows) { return rows; }
    export function applyOptimisticSegmentEdit(rows) { return { rows, patch: null }; }
    export function reconcileConflictSegment(rows) { return rows; }
    export function revertOptimisticSegmentEdit(rows) { return rows; }
  `);

  let hookCode = await compile("../hooks/use-classroom.ts");
  const replacements = [
    ['from "react"', `from ${JSON.stringify(reactStubUrl)}`],
    ['from "@/lib/audio-store"', `from ${JSON.stringify(audioStoreStubUrl)}`],
    ['from "@/lib/audio-timeline"', `from ${JSON.stringify(audioTimelineUrl)}`],
    ['from "@/lib/live-audio-recorder"', `from ${JSON.stringify(liveAudioRecorderStubUrl)}`],
    ['from "@/lib/classroom-client"', `from ${JSON.stringify(clientStubUrl)}`],
    ['from "@/lib/export-recovery"', `from ${JSON.stringify(exportRecoveryStubUrl)}`],
    ['from "@/hooks/use-notes-autosave"', `from ${JSON.stringify(notesHookStubUrl)}`],
    ['from "@/lib/local-journal"', `from ${JSON.stringify(localJournalStubUrl)}`],
    ['from "@/lib/segment-sync"', `from ${JSON.stringify(segmentSyncStubUrl)}`],
    ['from "@/lib/segment-edit"', `from ${JSON.stringify(segmentEditStubUrl)}`],
    ['from "@/lib/reauth"', `from ${JSON.stringify(reauthStubUrl)}`],
    ['from "@/lib/classroom-polling"', `from ${JSON.stringify(topPollingUrl)}`],
    ['from "@/lib/gemini-failover"', `from ${JSON.stringify(failoverStubUrl)}`],
    ['from "@/lib/gemini-live"', `from ${JSON.stringify(geminiLiveStubUrl)}`],
    ['from "@/lib/gemini-chunks"', `from ${JSON.stringify(chunksStubUrl)}`],
    ['from "@/lib/media-import"', `from ${JSON.stringify(mediaImportStubUrl)}`],
    ['from "@/lib/mic-capture"', `from ${JSON.stringify(micUrl)}`],
    ['from "@/lib/connection-preferences"', `from ${JSON.stringify(prefsStubUrl)}`],
    ['from "@/lib/translation-key-pool"', `from ${JSON.stringify(keyPoolStubUrl)}`],
    ['from "@/lib/translation-request"', `from ${JSON.stringify(translationRequestStubUrl)}`],
    ['from "@/lib/translation-client"', `from ${JSON.stringify(translationClientStubUrl)}`],
    ['from "@/lib/save-queue"', `from ${JSON.stringify(saveQueueStubUrl)}`],
    ['from "@/lib/segment-journal"', `from ${JSON.stringify(segmentJournalStubUrl)}`],
    ['from "@/lib/sync-scope"', `from ${JSON.stringify(syncScopeUrl)}`],
    ['from "@/lib/translation-config"', `from ${JSON.stringify(translationConfigStubUrl)}`],
    ['from "@/lib/semantic-translation"', `from ${JSON.stringify(topSemanticUrl)}`],
    ['from "@/lib/fast-translation"', `from ${JSON.stringify(fastTranslationStubUrl)}`],
    ['from "@/lib/demo-data"', `from ${JSON.stringify(demoStubUrl)}`],
    ['from "@/lib/classroom-types"', `from ${JSON.stringify(topTypesUrl)}`],
  ];
  for (const [from, to] of replacements) {
    hookCode = hookCode.replaceAll(from, to);
  }
  ({ useClassroom: runClassroomHook } = await import(asModule(hookCode)));

  return {
    audioTimelineUrl,
    setAudioStore(store) {
      activeAudioStore = store;
    },
    setRunChunkedMediaImport(fn) {
      activeRunChunkedMediaImport = fn;
    },
    setFlushSegmentBatch(fn) {
      activeFlushSegmentBatch = fn;
    },
    resetHookState() {
      states = [];
      refs = [];
      ctx.states = states;
      ctx.refs = refs;
    },
    renderHook() {
      cursor = 0;
      refCursor = 0;
      return runClassroomHook();
    },
    dispose() {
      delete globalThis[ctxKey];
    },
  };
}

test("useClassroom importMedia sets audioStorageWarning for quota, limit, error, unsupported, and rejected saveMediaBlob promises", async () => {
  const harness = await createUseClassroomImportHarness();

  harness.setRunChunkedMediaImport(async ({ setup }) => {
    const session = await setup({
      getDurationSeconds: () => 4,
      getProgressState: () => ({
        completedChunks: 1,
        currentChunk: 1,
        totalChunks: 1,
        transcribingDone: true,
      }),
      emitChunkProgress: () => {},
    });
    session.onChunkTranscript({
      text: "Hello from classroom import.",
      offsetMs: 0,
      chunkIndex: 1,
      totalChunks: 1,
    });
    await session.cleanup?.();
    return {
      phase: "completed",
      cancelled: false,
      classroomId: session.classroomId,
      savedSegments: 1,
      queuedSegments: 0,
      failedTranslations: 0,
      transcribedSegments: 1,
    };
  });

  const cases = [
    {
      label: "quota",
      saveMediaBlob: async () => ({
        ok: false,
        reason: "quota",
        message: "浏览器本地存储空间不足。",
      }),
      expected: "浏览器本地存储空间不足。",
    },
    {
      label: "limit",
      saveMediaBlob: async () => ({
        ok: false,
        reason: "limit",
        message: "文件超过 200 MB 上限。",
      }),
      expected: "文件超过 200 MB 上限。",
    },
    {
      label: "error",
      saveMediaBlob: async () => ({
        ok: false,
        reason: "error",
        message: "IndexedDB 打开失败。",
      }),
      expected: "IndexedDB 打开失败。",
    },
    {
      label: "unsupported",
      saveMediaBlob: async () => ({
        ok: false,
        reason: "unsupported",
        message: "当前浏览器环境不支持本地 IndexedDB 音频存储。",
      }),
      expected: "当前浏览器环境不支持本地 IndexedDB 音频存储。",
    },
    {
      label: "rejected-error",
      saveMediaBlob: async () => {
        throw new Error("Unexpected IDB rejection");
      },
      expected: "Unexpected IDB rejection",
    },
    {
      label: "rejected-fallback",
      saveMediaBlob: async () => {
        throw new Error("");
      },
      expected: "本地音频保存失败，转写与笔记不受影响。",
    },
  ];

  try {
    for (const testCase of cases) {
      harness.resetHookState();
      harness.setAudioStore({
        saveMediaBlob: testCase.saveMediaBlob,
        async updateSessionDuration() {},
        async getAudioMetadata() {
          return null;
        },
        async deleteClassroomAudio() {},
      });

      const hook = harness.renderHook();
      await hook.importMedia({
        file: new File([new Uint8Array([1, 2, 3, 4])], "lecture.wav", {
          type: "audio/wav",
        }),
        title: `Classroom ${testCase.label}`,
        destination: "new",
        retainLocalAudio: true,
        onProgress: () => {},
      });
      const updated = harness.renderHook();
      assert.equal(
        updated.audioStorageWarning,
        testCase.expected,
        `useClassroom must set audioStorageWarning for ${testCase.label}`,
      );
    }
  } finally {
    harness.dispose();
  }
});

test("useClassroom importMedia rolls back orphaned audio blobs on terminal 404 failure, preserves audio for recoverable quarantines/saved/queued/appends, and preserves primary errors", async () => {
  const harness = await createUseClassroomImportHarness({
    classroomIdPrefix: "cls-uc-rb-",
    classroomTitle: "UC Rollback",
  });
  const idbHelpersUrl = asModule(await compile("../lib/idb-helpers.ts"));
  const audioStoreImplUrl = asModule(
    (await compile("../lib/audio-store.ts"))
      .replace('from "./idb-helpers"', "from " + JSON.stringify(idbHelpersUrl))
      .replace(
        'from "./audio-timeline"',
        "from " + JSON.stringify(harness.audioTimelineUrl),
      ),
  );
  const { createMemoryAudioStore } = await import(audioStoreImplUrl);

  const makeWavFile = (name = "lecture.wav") =>
    new File([new Uint8Array([1, 2, 3, 4])], name, { type: "audio/wav" });

  const createTrackedStore = () => {
    const memStore = createMemoryAudioStore();
    const deletedIds = [];
    const updatedDurations = [];
    const store = {
      ...memStore,
      async updateSessionDuration(classroomId, sessionIndex, durationMs) {
        updatedDurations.push({ classroomId, sessionIndex, durationMs });
        return memStore.updateSessionDuration(
          classroomId,
          sessionIndex,
          durationMs,
        );
      },
      async deleteClassroomAudio(id) {
        deletedIds.push(id);
        return memStore.deleteClassroomAudio(id);
      },
    };
    return { memStore, store, deletedIds, updatedDurations };
  };

  const configureImportScenario = ({
    initialDurationSec = 4,
    finalDurationSec = 8,
    throwAfterDrain = null,
  } = {}) => {
    harness.setRunChunkedMediaImport(async ({ setup }) => {
      let durationSec = initialDurationSec;
      const session = await setup({
        getDurationSeconds: () => durationSec,
        getProgressState: () => ({
          completedChunks: 1,
          currentChunk: 1,
          totalChunks: 1,
          transcribingDone: true,
        }),
        emitChunkProgress: () => {},
      });
      try {
        session.onChunkTranscript({
          text: "Imported classroom segment.",
          offsetMs: 0,
          chunkIndex: 1,
          totalChunks: 1,
        });
        durationSec = finalDurationSec;
        await session.drainSaves?.();
        if (throwAfterDrain) {
          throw throwAfterDrain;
        }
        const counts = session.getCounts();
        return {
          phase: session.isPartial() ? "partial" : "completed",
          cancelled: false,
          classroomId: session.classroomId,
          ...counts,
        };
      } finally {
        await session.cleanup?.();
      }
    });
  };

  try {
    // 1. Terminal 404 deleted-classroom quarantine -> rolls back orphaned blob and skips updateSessionDuration
    {
      harness.resetHookState();
      const { memStore, store, deletedIds, updatedDurations } =
        createTrackedStore();
      harness.setAudioStore(store);
      harness.setFlushSegmentBatch(async ({ queue, onQuarantine }) => {
        for (const item of [...queue.values()]) {
          await onQuarantine(item, 404, "Classroom deleted");
        }
        return { ok: false, quarantinedCount: 1, quarantined404Count: 1 };
      });
      configureImportScenario({ initialDurationSec: 4, finalDurationSec: 12 });

      const result = await harness.renderHook().importMedia({
        file: makeWavFile("orphan-404.wav"),
        title: "Orphan Deleted Classroom",
        destination: "new",
        retainLocalAudio: true,
        onProgress: () => {},
      });

      assert.equal(result.savedSegments, 0);
      assert.equal(result.queuedSegments, 0);
      assert.deepEqual(
        deletedIds,
        [result.classroomId],
        "must delete orphaned classroom audio when all segments fail with terminal 404 quarantine",
      );
      assert.deepEqual(
        updatedDurations,
        [],
        "must skip updateSessionDuration after rolling back deleted audio",
      );
      assert.equal(await memStore.getClassroomAudio(result.classroomId), null);
      assert.equal(await memStore.getAudioMetadata(result.classroomId), null);
      memStore.close();
    }

    // 2. Recoverable (non-404, e.g. 422) quarantine -> preserves local audio & updates duration for retry
    {
      harness.resetHookState();
      const { memStore, store, deletedIds, updatedDurations } =
        createTrackedStore();
      harness.setAudioStore(store);
      harness.setFlushSegmentBatch(async ({ queue, onQuarantine }) => {
        for (const item of [...queue.values()]) {
          await onQuarantine(item, 422, "Invalid segment payload");
        }
        return { ok: false, quarantinedCount: 1 };
      });
      configureImportScenario({ initialDurationSec: 4, finalDurationSec: 11 });

      const result = await harness.renderHook().importMedia({
        file: makeWavFile("recoverable-422.wav"),
        title: "Recoverable Quarantined Classroom",
        destination: "new",
        retainLocalAudio: true,
        onProgress: () => {},
      });

      assert.equal(result.phase, "partial");
      assert.equal(result.savedSegments, 0);
      assert.equal(result.queuedSegments, 0);
      assert.deepEqual(
        deletedIds,
        [],
        "must preserve local audio when quarantined segments are recoverable (status !== 404)",
      );
      assert.deepEqual(updatedDurations, [
        {
          classroomId: result.classroomId,
          sessionIndex: 0,
          durationMs: 11000,
        },
      ]);
      assert.ok(
        await memStore.getClassroomAudio(result.classroomId),
        "must keep audio blob available for later requeueQuarantined recovery",
      );
      memStore.close();
    }

    // 3. Terminal 404 quarantine when saveMediaBlob resolves ok: false (retainedSessionIndex === null)
    {
      harness.resetHookState();
      const deletedIds = [];
      harness.setAudioStore({
        async saveMediaBlob() {
          return { ok: false, reason: "error", message: "Partial write failed" };
        },
        async updateSessionDuration() {},
        async getAudioMetadata() {
          return null;
        },
        async deleteClassroomAudio(id) {
          deletedIds.push(id);
        },
      });
      harness.setFlushSegmentBatch(async ({ queue, onQuarantine }) => {
        for (const item of [...queue.values()]) {
          await onQuarantine(item, 404, "Classroom not found");
        }
        return { ok: false, quarantinedCount: 1, quarantined404Count: 1 };
      });
      configureImportScenario();

      const result = await harness.renderHook().importMedia({
        file: makeWavFile("partial-write.wav"),
        title: "Partial Write Rollback",
        destination: "new",
        retainLocalAudio: true,
        onProgress: () => {},
      });

      assert.deepEqual(
        deletedIds,
        [result.classroomId],
        "must still attempt deleteClassroomAudio even if retainedSessionIndex is null",
      );
    }

    // 4. Primary import error is preserved when deleteClassroomAudio rejects, and importing state resets
    {
      harness.resetHookState();
      let deleteAttempted = false;
      harness.setAudioStore({
        async saveMediaBlob(input) {
          return {
            ok: true,
            totalBytes: input.blob.size,
            chunkIndex: 0,
            sessionIndex: 0,
          };
        },
        async updateSessionDuration() {},
        async getAudioMetadata() {
          return null;
        },
        async deleteClassroomAudio() {
          deleteAttempted = true;
          throw new Error("rollback IDB explosion");
        },
      });
      harness.setFlushSegmentBatch(async ({ queue, onQuarantine }) => {
        for (const item of [...queue.values()]) {
          await onQuarantine(item, 404, "Classroom not found");
        }
        return { ok: false, quarantinedCount: 1, quarantined404Count: 1 };
      });
      configureImportScenario({
        throwAfterDrain: new Error("Primary import failure: classroom deleted"),
      });

      await assert.rejects(
        () =>
          harness.renderHook().importMedia({
            file: makeWavFile("error-mask.wav"),
            title: "Rollback Error Masking Guard",
            destination: "new",
            retainLocalAudio: true,
            onProgress: () => {},
          }),
        (err) => {
          assert.doesNotMatch(
            String(err?.message ?? err),
            /rollback IDB explosion/,
          );
          assert.match(
            String(err?.message ?? err),
            /Primary import failure: classroom deleted/,
          );
          return true;
        },
      );
      assert.equal(deleteAttempted, true);
      assert.equal(
        harness.renderHook().importing,
        false,
        "must reset importing state to false even when rollback rejects",
      );
    }

    // 5. Saved segments > 0 -> keeps audio blob and updates session duration
    {
      harness.resetHookState();
      const { memStore, store, deletedIds, updatedDurations } =
        createTrackedStore();
      harness.setAudioStore(store);
      harness.setFlushSegmentBatch(async ({ queue, onAck }) => {
        for (const item of [...queue.values()]) {
          await onAck(item);
        }
        return { ok: true, quarantinedCount: 0 };
      });
      configureImportScenario({ initialDurationSec: 4, finalDurationSec: 10 });

      const result = await harness.renderHook().importMedia({
        file: makeWavFile("saved.wav"),
        title: "Saved Classroom",
        destination: "new",
        retainLocalAudio: true,
        onProgress: () => {},
      });

      assert.ok(result.savedSegments > 0);
      assert.equal(result.queuedSegments, 0);
      assert.deepEqual(deletedIds, []);
      assert.deepEqual(updatedDurations, [
        {
          classroomId: result.classroomId,
          sessionIndex: 0,
          durationMs: 10000,
        },
      ]);
      assert.ok(await memStore.getClassroomAudio(result.classroomId));
      memStore.close();
    }

    // 6. Queued segments > 0 (savedSegments === 0) -> keeps audio blob and updates session duration
    {
      harness.resetHookState();
      const { memStore, store, deletedIds, updatedDurations } =
        createTrackedStore();
      harness.setAudioStore(store);
      harness.setFlushSegmentBatch(async () => ({
        ok: false,
        quarantinedCount: 0,
      }));
      configureImportScenario({ initialDurationSec: 4, finalDurationSec: 9 });

      const result = await harness.renderHook().importMedia({
        file: makeWavFile("queued.wav"),
        title: "Queued Classroom",
        destination: "new",
        retainLocalAudio: true,
        onProgress: () => {},
      });

      assert.equal(result.savedSegments, 0);
      assert.ok(result.queuedSegments > 0);
      assert.deepEqual(deletedIds, []);
      assert.deepEqual(updatedDurations, [
        {
          classroomId: result.classroomId,
          sessionIndex: 0,
          durationMs: 9000,
        },
      ]);
      assert.ok(await memStore.getClassroomAudio(result.classroomId));
      memStore.close();
    }

    // 7. Existing-classroom append (destination: "current") -> never deletes prior classroom audio even on 404 quarantine
    {
      harness.resetHookState();
      const { memStore, store, deletedIds } = createTrackedStore();
      harness.setAudioStore(store);

      harness.setFlushSegmentBatch(async ({ queue, onAck }) => {
        for (const item of [...queue.values()]) {
          await onAck(item);
        }
        return { ok: true, quarantinedCount: 0 };
      });
      configureImportScenario({ initialDurationSec: 4, finalDurationSec: 4 });

      const initialResult = await harness.renderHook().importMedia({
        file: makeWavFile("part1.wav"),
        title: "Existing Classroom",
        destination: "new",
        retainLocalAudio: true,
        onProgress: () => {},
      });
      assert.ok(await memStore.getClassroomAudio(initialResult.classroomId));

      harness.setFlushSegmentBatch(async ({ queue, onQuarantine }) => {
        for (const item of [...queue.values()]) {
          await onQuarantine(item, 404, "Classroom deleted");
        }
        return { ok: false, quarantinedCount: 1, quarantined404Count: 1 };
      });
      configureImportScenario({ initialDurationSec: 4, finalDurationSec: 6 });

      const appendResult = await harness.renderHook().importMedia({
        file: makeWavFile("part2.wav"),
        title: "Existing Classroom",
        destination: "current",
        retainLocalAudio: true,
        onProgress: () => {},
      });

      assert.equal(appendResult.classroomId, initialResult.classroomId);
      assert.equal(appendResult.savedSegments, 0);
      assert.equal(appendResult.queuedSegments, 0);
      assert.deepEqual(
        deletedIds,
        [],
        "must never call deleteClassroomAudio when appending to an existing classroom",
      );
      assert.ok(await memStore.getClassroomAudio(initialResult.classroomId));
      memStore.close();
    }
  } finally {
    harness.dispose();
  }
});

test("app/records/page.tsx wires onAudioWarning, renders warning inside ImportMediaDialog, withholds auto-redirect until open/close, and preserves auto-redirect without warnings", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");

  // Compile real ImportMediaDialog with real React so we can render its markup with audioWarning
  const compileTsx = async (relPath) =>
    ts.transpileModule(
      await readFile(new URL(relPath, import.meta.url), "utf8"),
      {
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
        },
      },
    ).outputText;

  const dialogStubUrl = asModule(`
    const React = globalThis.__recReact.React;
    export function Dialog({ open, children }) {
      return open ? React.createElement("div", { role: "dialog" }, children) : null;
    }
    export function DialogContent({ className, children }) {
      return React.createElement("div", { className }, children);
    }
    export function DialogTitle({ className, children }) {
      return React.createElement("h2", { className }, children);
    }
    export function DialogDescription({ className, children }) {
      return React.createElement("p", { className }, children);
    }
  `);
  const lucideStubUrl = asModule(`
    const React = globalThis.__recReact.React;
    const icon = (name) => (props) => React.createElement("svg", { "data-icon": name, ...props });
    export const AlertCircle = icon("AlertCircle");
    export const CheckCircle2 = icon("CheckCircle2");
    export const FileAudio = icon("FileAudio");
    export const FileVideo = icon("FileVideo");
    export const Loader2 = icon("Loader2");
    export const Settings2 = icon("Settings2");
    export const Upload = icon("Upload");
    export const Search = icon("Search");
    export const BookOpen = icon("BookOpen");
    export const Pencil = icon("Pencil");
    export const Trash2 = icon("Trash2");
    export const RotateCcw = icon("RotateCcw");
    export const Download = icon("Download");
    export const RefreshCw = icon("RefreshCw");
    export const FileUp = icon("FileUp");
    export const Folder = icon("Folder");
    export const FolderPlus = icon("FolderPlus");
    export const Tag = icon("Tag");
    export const X = icon("X");
  `);

  // Stateful React harness for driving RecordsPage + ImportMediaDialog interactively
  let hookStates = [];
  let hookRefs = [];
  let stateIdx = 0;
  let refIdx = 0;
  globalThis.__recReact = {
    states: hookStates,
    refs: hookRefs,
    nextState: () => stateIdx++,
    nextRef: () => refIdx++,
    React,
  };
  const statefulReactUrl = asModule(`
    const R = globalThis.__recReact.React;
    export const Fragment = R.Fragment;
    export function useState(init) {
      const states = globalThis.__recReact.states;
      const idx = globalThis.__recReact.nextState();
      if (!(idx in states)) {
        states[idx] = typeof init === "function" ? init() : init;
      }
      const setState = (next) => {
        const prev = states[idx];
        states[idx] = typeof next === "function" ? next(prev) : next;
      };
      return [states[idx], setState];
    }
    export function useRef(init) {
      const idx = globalThis.__recReact.nextRef();
      if (!(idx in globalThis.__recReact.refs)) {
        globalThis.__recReact.refs[idx] = { current: init };
      }
      return globalThis.__recReact.refs[idx];
    }
    export function useEffect() {}
    export function useCallback(fn) { return fn; }
    export function useMemo(fn) { return fn(); }
    export default R;
  `);

  const jsxRuntimeStubUrl = asModule(`
    const R = globalThis.__recReact.React;
    export const Fragment = R.Fragment;
    export function jsx(type, props, key) {
      const { children, ...rest } = props ?? {};
      const finalProps = key !== undefined ? { ...rest, key } : rest;
      if (children === undefined) return R.createElement(type, finalProps);
      return R.createElement(type, finalProps, children);
    }
    export function jsxs(type, props, key) {
      const { children, ...rest } = props ?? {};
      const finalProps = key !== undefined ? { ...rest, key } : rest;
      if (Array.isArray(children)) {
        return R.createElement(type, finalProps, ...children);
      }
      return R.createElement(type, finalProps, children);
    }
  `);

  // Compile real ImportMediaDialog with our stateful React harness so we can drive a full import and inspect rendered HTML
  let dialogCode = await compileTsx("../components/import-media-dialog.tsx");
  dialogCode = dialogCode
    .replaceAll('from "react/jsx-runtime"', `from ${JSON.stringify(jsxRuntimeStubUrl)}`)
    .replaceAll('from "react"', `from ${JSON.stringify(statefulReactUrl)}`)
    .replaceAll('from "lucide-react"', `from ${JSON.stringify(lucideStubUrl)}`)
    .replaceAll('from "@/components/ui/dialog"', `from ${JSON.stringify(dialogStubUrl)}`)
    .replaceAll('from "@/lib/classroom-types"', `from ${JSON.stringify(topTypesUrl)}`)
    .replaceAll('from "@/lib/classroom-client"', `from ${JSON.stringify(topClientUrl)}`)
    .replaceAll('from "@/lib/media-import"', `from ${JSON.stringify(compiledMediaImportUrl)}`);
  const { ImportMediaDialog } = await import(asModule(dialogCode));

  // Compile real app/records/page.tsx with captured ImportMediaDialog props and mocked router + runRecordsMediaImport
  const routerPushes = [];
  let capturedDialogProps = null;
  let mockRunRecordsImportImpl = null;
  globalThis.__recTest = {
    push: (href) => routerPushes.push(href),
    captureDialog: (props) => {
      capturedDialogProps = props;
      return null;
    },
    runRecordsMediaImport: (params) => mockRunRecordsImportImpl(params),
  };

  const nextNavStubUrl = asModule(`
    export function useRouter() {
      return { push: (href) => globalThis.__recTest.push(href) };
    }
  `);
  const captureDialogStubUrl = asModule(`
    export function ImportMediaDialog(props) {
      return globalThis.__recTest.captureDialog(props);
    }
  `);
  const noopComponentUrl = asModule(`
    export default function Noop({ children }) { return children ?? null; }
    export function ClassroomExportDialog() { return null; }
    export function ConnectionSettings() { return null; }
    export function RecordsShell({ children }) { return children ?? null; }
    export function LiveStatusRegion() { return null; }
    export function RecoveryBanner() { return null; }
  `);
  const recordsImportMockUrl = asModule(`
    export function runRecordsMediaImport(params) {
      return globalThis.__recTest.runRecordsMediaImport(params);
    }
  `);
  const recordsPrefsStubUrl = asModule(`
    export function clearConnectionSettings() {}
    export function readConnectionSettings(_s, init) { return init; }
    export function resolveMissingConnectionKeys() { return null; }
    export function saveConnectionSettings() {}
  `);
  const recordsSearchStubUrl = asModule(`
    export function buildRecordDetailHref(id) { return "/?classroom=" + id; }
    export function buildRecordListUrl() { return "/api/classrooms"; }
    export function parseRecordListSearchParams() { return { view: "active", scope: "all", search: "", offset: 0 }; }
    export function splitTextByQuery(t) { return [{ text: t, match: false }]; }
  `);
  const recordsUseClassroomStubUrl = asModule(`
    export const initialSettings = {
      geminiKey: "",
      chunkModel: "gemini-2.5-flash",
      translationModel: "deepseek-chat",
      translationKeys: [],
      translationConcurrency: 2,
      retainLocalAudio: true,
      customVocabulary: "",
    };
  `);
  const recordsAudioStoreStubUrl = asModule(`
    export function formatLocalAudioCleanupError(e) { return String(e); }
    export function getClassroomAudioStore() { return {}; }
    export function retryLocalAudioCleanup() { return Promise.resolve({ ok: true }); }
    export function trashClassroomAndClearLocalAudio() { return Promise.resolve({ ok: true }); }
  `);

  const recordsJournalStubUrl = asModule(`
    export function createSegmentJournal() {
      return {
        listPending: async () => [],
        deleteClassroomPending: async () => {},
        close() {},
      };
    }
  `);

  let recordsCode = await compileTsx("../app/records/page.tsx");
  recordsCode = recordsCode
    .replaceAll('from "react/jsx-runtime"', `from ${JSON.stringify(jsxRuntimeStubUrl)}`)
    .replaceAll('from "react"', `from ${JSON.stringify(statefulReactUrl)}`)
    .replaceAll('from "next/navigation"', `from ${JSON.stringify(nextNavStubUrl)}`)
    .replaceAll('from "lucide-react"', `from ${JSON.stringify(lucideStubUrl)}`)
    .replaceAll('from "@/components/import-media-dialog"', `from ${JSON.stringify(captureDialogStubUrl)}`)
    .replaceAll('from "@/components/classroom-link"', `from ${JSON.stringify(noopComponentUrl)}`)
    .replaceAll('from "@/components/classroom-export-dialog"', `from ${JSON.stringify(noopComponentUrl)}`)
    .replaceAll('from "@/components/connection-settings"', `from ${JSON.stringify(noopComponentUrl)}`)
    .replaceAll('from "@/components/records-shell"', `from ${JSON.stringify(noopComponentUrl)}`)
    .replaceAll('from "@/components/live-status-region"', `from ${JSON.stringify(noopComponentUrl)}`)
    .replaceAll('from "@/components/recovery-banner"', `from ${JSON.stringify(noopComponentUrl)}`)
    .replaceAll('from "@/components/ui/dialog"', `from ${JSON.stringify(dialogStubUrl)}`)
    .replaceAll('from "@/lib/classroom-client"', `from ${JSON.stringify(topClientUrl)}`)
    .replaceAll('from "@/lib/classroom-types"', `from ${JSON.stringify(topTypesUrl)}`)
    .replaceAll('from "@/lib/transcript-search"', `from ${JSON.stringify(recordsSearchStubUrl)}`)
    .replaceAll('from "@/hooks/use-classroom"', `from ${JSON.stringify(recordsUseClassroomStubUrl)}`)
    .replaceAll('from "@/lib/connection-preferences"', `from ${JSON.stringify(recordsPrefsStubUrl)}`)
    .replaceAll('from "@/lib/records-media-import"', `from ${JSON.stringify(recordsImportMockUrl)}`)
    .replaceAll('from "@/lib/audio-store"', `from ${JSON.stringify(recordsAudioStoreStubUrl)}`)
    .replaceAll('from "@/lib/segment-journal"', `from ${JSON.stringify(recordsJournalStubUrl)}`);

  const { default: RecordsPage } = await import(asModule(recordsCode));

  const renderRecordsPage = () => {
    stateIdx = 0;
    refIdx = 0;
    const tree = RecordsPage();
    // Walk tree to invoke ImportMediaDialog stub so capturedDialogProps updates
    const walk = (node) => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const child of node) walk(child);
        return;
      }
      if (typeof node.type === "function") {
        node.type(node.props ?? {});
      }
      if (node.props?.children) {
        walk(node.props.children);
      }
    };
    walk(tree);
    return capturedDialogProps;
  };

  try {
    // Open dialog
    let props = renderRecordsPage();
    props.onOpenChange(true);
    props = renderRecordsPage();
    assert.equal(props.open, true);
    assert.equal(props.audioWarning, "");

    // Scenario A: Completed import WITH audio retention warning -> withholds auto-redirect and renders warning in ImportMediaDialog
    const warningMsg = "IndexedDB 写入失败，转写与笔记不受影响。";
    const receivedParams = [];
    mockRunRecordsImportImpl = async (params) => {
      receivedParams.push(params);
      assert.equal(
        typeof params.onAudioWarning,
        "function",
        "RecordsPage must wire onAudioWarning to runRecordsMediaImport",
      );
      params.onAudioWarning(warningMsg);
      // Duplicate callback in the same run must be deduplicated
      params.onAudioWarning("duplicate warning should be ignored");
      return {
        phase: "completed",
        cancelled: false,
        classroomId: "cls-warn-ui-1",
        savedSegments: 3,
        queuedSegments: 0,
        failedTranslations: 0,
        transcribedSegments: 3,
      };
    };

    const warnResult = await props.onRunImport({
      file: new File([new Uint8Array([1, 2, 3, 4])], "lecture.mp3", {
        type: "audio/mpeg",
      }),
      title: "Warning Lecture",
      destination: "new",
      retainLocalAudio: true,
      onProgress: () => {},
    });

    // Call onCompleted using the ORIGINAL props closure (verifying ref avoids stale React state!)
    props.onCompleted(warnResult);
    props = renderRecordsPage();

    assert.equal(
      routerPushes.length,
      0,
      "RecordsPage must withhold auto-redirect when completed import has an audio retention warning",
    );
    assert.equal(
      props.open,
      true,
      "ImportMediaDialog must remain open so the user can read the audio warning",
    );
    assert.equal(
      props.audioWarning,
      warningMsg,
      "RecordsPage must pass the deduplicated audioWarning into ImportMediaDialog",
    );

    // Drive real ImportMediaDialog component to completed state and verify rendered HTML contains the inline warning banner and open-classroom button
    const dialogStates = [];
    const dialogRefs = [];
    const origStates = globalThis.__recReact.states;
    const origRefs = globalThis.__recReact.refs;
    globalThis.__recReact.states = dialogStates;
    globalThis.__recReact.refs = dialogRefs;
    const renderDialog = (dlgProps) => {
      stateIdx = 0;
      refIdx = 0;
      return ImportMediaDialog(dlgProps);
    };
    const findNode = (node, pred) => {
      if (!node || typeof node !== "object") return null;
      if (Array.isArray(node)) {
        for (const child of node) {
          const hit = findNode(child, pred);
          if (hit) return hit;
        }
        return null;
      }
      if (pred(node)) return node;
      return findNode(node.props?.children, pred);
    };

    let dlgTree = renderDialog({
      ...props,
      onRunImport: async ({ onProgress }) => {
        onProgress({
          phase: "transcribing",
          completedChunks: 1,
          currentChunk: 1,
          totalChunks: 1,
          classroomId: "cls-warn-ui-1",
          savedSegments: 3,
          queuedSegments: 0,
          failedTranslations: 0,
          transcribedSegments: 3,
        });
        return warnResult;
      },
    });
    const fileInput = findNode(dlgTree, (n) => n.type === "input" && n.props?.type === "file");
    assert.ok(fileInput, "ImportMediaDialog must render file input");
    fileInput.props.onChange({
      target: {
        files: [new File([new Uint8Array([1, 2, 3, 4])], "lecture.mp3", { type: "audio/mpeg" })],
        value: "lecture.mp3",
      },
    });
    dlgTree = renderDialog({
      ...props,
      onRunImport: async ({ onProgress }) => {
        onProgress({
          phase: "transcribing",
          completedChunks: 1,
          currentChunk: 1,
          totalChunks: 1,
          classroomId: "cls-warn-ui-1",
          savedSegments: 3,
          queuedSegments: 0,
          failedTranslations: 0,
          transcribedSegments: 3,
        });
        return warnResult;
      },
    });
    const startBtn = findNode(
      dlgTree,
      (n) => n.type === "button" && n.props?.children === "开始导入",
    );
    assert.ok(startBtn, "ImportMediaDialog must render start import button");
    await startBtn.props.onClick();

    dlgTree = renderDialog(props);
    const completedHtml = renderToStaticMarkup(dlgTree);
    assert.ok(
      completedHtml.includes(warningMsg),
      "ImportMediaDialog must render the inline audio warning text on completed state",
    );
    assert.ok(
      completedHtml.includes("import-alert is-warning"),
      "ImportMediaDialog must use .import-alert.is-warning styling",
    );
    assert.ok(
      completedHtml.includes("打开课堂"),
      "ImportMediaDialog must render the open-classroom button on completed state",
    );

    // Clicking "打开课堂" closes dialog and navigates to classroom
    const openBtn = findNode(
      dlgTree,
      (n) => n.type === "button" && n.props?.children === "打开课堂",
    );
    assert.ok(openBtn, "open-classroom button must be present");
    globalThis.__recReact.states = origStates;
    globalThis.__recReact.refs = origRefs;
    openBtn.props.onClick();
    props = renderRecordsPage();
    assert.equal(props.open, false, "clicking open-classroom closes dialog");
    assert.equal(props.audioWarning, "", "closing dialog clears audioWarning");
    assert.deepEqual(routerPushes, ["/?classroom=cls-warn-ui-1"]);

    // Scenario B: Completed import WITHOUT audio retention warning -> auto-redirects immediately
    props.onOpenChange(true);
    props = renderRecordsPage();
    mockRunRecordsImportImpl = async () => ({
      phase: "completed",
      cancelled: false,
      classroomId: "cls-clean-1",
      savedSegments: 2,
      queuedSegments: 0,
      failedTranslations: 0,
      transcribedSegments: 2,
    });
    const cleanResult = await props.onRunImport({
      file: new File([new Uint8Array([1, 2, 3, 4])], "clean.mp3", {
        type: "audio/mpeg",
      }),
      title: "Clean Lecture",
      destination: "new",
      retainLocalAudio: true,
      onProgress: () => {},
    });
    props.onCompleted(cleanResult);
    props = renderRecordsPage();
    assert.equal(
      props.open,
      false,
      "RecordsPage must close dialog on clean completion without audio warning",
    );
    assert.deepEqual(
      routerPushes,
      ["/?classroom=cls-warn-ui-1", "/?classroom=cls-clean-1"],
      "RecordsPage must preserve auto-redirect when no audio warning occurred",
    );
  } finally {
    delete globalThis.__recReact;
    delete globalThis.__recTest;
  }
});

test("runRecordsMediaImport survives transient HTTP 503 blips with concurrent callbacks across durable journal and IndexedDB-disabled modes (Cases A, B, C)", async () => {
  const { runRecordsMediaImport, createSegmentJournal } =
    await loadRecordsMediaImport();
  const origFetch = globalThis.fetch;
  const origIndexedDB = Object.getOwnPropertyDescriptor(
    globalThis,
    "indexedDB",
  );

  const runBlipCase = async ({
    caseId,
    durationSeconds,
    chunkCount,
    disableIdb,
    outageMode,
  }) => {
    const env = createFakeAudioEnv(durationSeconds);
    const journal = disableIdb ? undefined : createSegmentJournal(null);
    if (disableIdb) {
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
    } else if (origIndexedDB) {
      Object.defineProperty(globalThis, "indexedDB", origIndexedDB);
    } else {
      delete globalThis.indexedDB;
    }

    try {
      let chunkIdx = 0;
      let outageStartAt = 0;
      const outageDurationMs = 550;
      let save503Count = 0;
      const savedById = new Map();

      globalThis.fetch = async (url, init) => {
        const path = String(url);
        if (path === "/api/classrooms" && init?.method === "POST") {
          return new Response(
            JSON.stringify({ id: `cls-${caseId}`, title: caseId }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (path === "/api/gemini/transcribe") {
          const idx = chunkIdx++;
          await new Promise((r) => setTimeout(r, 35));
          return new Response(
            JSON.stringify({
              text: `Case ${caseId} chunk ${idx + 1} transcript sentence.`,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (path === "/api/translate") {
          const body = JSON.parse(init.body);
          await new Promise((r) => setTimeout(r, 25));
          return new Response(
            JSON.stringify({ translation: `中文译文：${body.text}` }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (path === "/api/translate/segments") {
          const body = JSON.parse(init.body);
          return new Response(
            JSON.stringify({
              groups: body.fragments.map((f) => ({
                ids: [f.id],
                translation: `精修译文：${f.text}`,
              })),
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (path === `/api/classrooms/cls-${caseId}/segments`) {
          const payload = JSON.parse(init.body);
          const hasDraft = payload.segments.some((s) => Boolean(s.chinese));
          const shouldStartOutage =
            outageMode === "draft" ? hasDraft : true;
          if (!outageStartAt && shouldStartOutage) {
            outageStartAt = Date.now();
          }
          if (
            outageStartAt > 0 &&
            Date.now() - outageStartAt < outageDurationMs
          ) {
            save503Count++;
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
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      };

      const result = await runRecordsMediaImport({
        file: env.file,
        title: caseId,
        settings: {
          ...baseImportSettings,
          translationConcurrency: 2,
        },
        signal: new AbortController().signal,
        onProgress: () => {},
        ...(journal ? { journal } : {}),
        saveRetry: {
          maxAttempts: 4,
          baseDelayMs: 120,
          maxDelayMs: 500,
          flushIntervalMs: 40,
        },
      });

      assert.ok(save503Count >= 1, `${caseId}: expected at least one 503`);
      assert.equal(result.phase, "completed", `${caseId}: expected completed`);
      assert.equal(result.savedSegments, chunkCount, `${caseId}: savedSegments`);
      assert.equal(result.queuedSegments, 0, `${caseId}: queuedSegments`);
      assert.equal(
        result.unpersistedTranslations ?? 0,
        0,
        `${caseId}: unpersistedTranslations`,
      );
      assert.equal(
        result.unpersistedSegments ?? 0,
        0,
        `${caseId}: unpersistedSegments`,
      );
      assert.equal(result.failedTranslations, 0, `${caseId}: failedTranslations`);
      assert.equal(savedById.size, chunkCount, `${caseId}: server segments`);
      for (const seg of savedById.values()) {
        assert.ok(
          seg.chinese.length > 0,
          `${caseId}: segment ${seg.id} missing translation on server`,
        );
      }
      if (journal) {
        const pending = await journal.listPendingForClassroom(`cls-${caseId}`);
        assert.equal(pending.length, 0, `${caseId}: journal pending count`);
      }
    } finally {
      journal?.close();
      env.restore();
    }
  };

  try {
    // Case A: durable journal + 550ms HTTP 503 blip during concurrent callbacks
    await runBlipCase({
      caseId: "case-a-durable",
      durationSeconds: 75,
      chunkCount: 5,
      disableIdb: false,
      outageMode: "initial",
    });

    // Case B: IndexedDB disabled + 550ms HTTP 503 blip on draft translation saves
    await runBlipCase({
      caseId: "case-b-nondurable-draft",
      durationSeconds: 55,
      chunkCount: 4,
      disableIdb: true,
      outageMode: "draft",
    });

    // Case C: IndexedDB disabled + 550ms HTTP 503 blip on initial English saves
    await runBlipCase({
      caseId: "case-c-nondurable-english",
      durationSeconds: 55,
      chunkCount: 4,
      disableIdb: true,
      outageMode: "initial",
    });
  } finally {
    if (origIndexedDB) {
      Object.defineProperty(globalThis, "indexedDB", origIndexedDB);
    } else {
      delete globalThis.indexedDB;
    }
    globalThis.fetch = origFetch;
  }
});

test("runRecordsMediaImport gates opportunistic flushes during cooldown and honors Retry-After and exponential backoff", async () => {
  const { runRecordsMediaImport, createSegmentJournal } =
    await loadRecordsMediaImport();
  const origFetch = globalThis.fetch;
  // 75s -> 5 chunks
  const env = createFakeAudioEnv(75);
  const journal = createSegmentJournal(null);

  try {
    let chunkIdx = 0;
    const postTimestamps = [];

    globalThis.fetch = async (url, init) => {
      const path = String(url);
      if (path === "/api/classrooms" && init?.method === "POST") {
        return new Response(
          JSON.stringify({ id: "cls-cooldown-ra", title: "Cooldown Retry-After" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/gemini/transcribe") {
        const idx = chunkIdx++;
        // Space chunks at 30ms so multiple onChunkTranscript + onDraft callbacks fire during cooldown
        await new Promise((r) => setTimeout(r, 30));
        return new Response(
          JSON.stringify({ text: `Backoff chunk ${idx + 1}.` }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/translate") {
        const body = JSON.parse(init.body);
        await new Promise((r) => setTimeout(r, 20));
        return new Response(
          JSON.stringify({ translation: `译文：${body.text}` }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/classrooms/cls-cooldown-ra/segments") {
        postTimestamps.push(Date.now());
        if (postTimestamps.length === 1) {
          return new Response(JSON.stringify({ error: "rate limited 503" }), {
            status: 503,
            headers: {
              "Content-Type": "application/json",
              "Retry-After": "0.25",
            },
          });
        }
        if (postTimestamps.length === 2) {
          return new Response(JSON.stringify({ error: "still overloaded" }), {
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
      title: "Cooldown Retry-After",
      settings: baseImportSettings,
      signal: new AbortController().signal,
      onProgress: () => {},
      journal,
      saveRetry: {
        maxAttempts: 4,
        baseDelayMs: 80,
        maxDelayMs: 400,
        flushIntervalMs: 25,
      },
    });

    assert.equal(result.phase, "completed");
    assert.equal(result.savedSegments, 5);
    assert.equal(result.queuedSegments, 0);
    assert.ok(
      postTimestamps.length >= 3,
      `expected at least 3 POSTs (2 failures + recovery), saw ${postTimestamps.length}`,
    );
    const gap1 = postTimestamps[1] - postTimestamps[0];
    const gap2 = postTimestamps[2] - postTimestamps[1];
    assert.ok(
      gap1 >= 210,
      `expected first retry to honor Retry-After (250ms), saw gap=${gap1}ms`,
    );
    assert.ok(
      gap2 >= 130,
      `expected second retry to honor exponential backoff (2*80ms=160ms), saw gap=${gap2}ms`,
    );
  } finally {
    journal.close();
    globalThis.fetch = origFetch;
    env.restore();
  }
});

test("runRecordsMediaImport healthy HTTP 200 immediately re-enables previously failed queued segments before final drain", async () => {
  const { runRecordsMediaImport, createSegmentJournal } =
    await loadRecordsMediaImport();
  const origFetch = globalThis.fetch;
  // 40s -> 3 chunks (offsets 0, 17000, 34000)
  const env = createFakeAudioEnv(40);
  const journal = createSegmentJournal(null);

  try {
    let chunkIdx = 0;
    let chunk0PostCount = 0;
    let chunk0SavedBeforeChunk2 = false;
    let chunk2Transcribed = false;
    let resolveChunk0Exhausted;
    const chunk0ExhaustedPromise = new Promise((resolve) => {
      resolveChunk0Exhausted = resolve;
    });
    let resolveChunk0Saved;
    const chunk0SavedPromise = new Promise((resolve) => {
      resolveChunk0Saved = resolve;
    });

    globalThis.fetch = async (url, init) => {
      const path = String(url);
      if (path === "/api/classrooms" && init?.method === "POST") {
        return new Response(
          JSON.stringify({ id: "cls-healthy-reset", title: "Healthy Reset" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/gemini/transcribe") {
        const idx = chunkIdx++;
        if (idx === 1) {
          // Wait for chunk 0 to hit maxAttempts=2 during the outage
          await chunk0ExhaustedPromise;
        }
        if (idx === 2) {
          // Hold chunk 2 open so we can prove chunk 0 is re-enabled and saved BEFORE final drain
          await Promise.race([
            chunk0SavedPromise,
            new Promise((r) => setTimeout(r, 5000)),
          ]);
          chunk2Transcribed = true;
        }
        return new Response(
          JSON.stringify({ text: `Recovery chunk ${idx + 1}.` }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/translate") {
        return new Response(JSON.stringify({ error: "translation disabled" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path === "/api/classrooms/cls-healthy-reset/segments") {
        const payload = JSON.parse(init.body);
        const offsets = payload.segments.map((s) => s.offset_ms);
        if (offsets.includes(0) && chunk0PostCount < 2) {
          chunk0PostCount++;
          if (chunk0PostCount === 2) {
            resolveChunk0Exhausted();
          }
          return new Response(JSON.stringify({ error: "transient 503" }), {
            status: 503,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (offsets.includes(0)) {
          if (!chunk2Transcribed) {
            chunk0SavedBeforeChunk2 = true;
          }
          resolveChunk0Saved();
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
      title: "Healthy Reset",
      settings: baseImportSettings,
      signal: new AbortController().signal,
      onProgress: () => {},
      journal,
      saveRetry: {
        maxAttempts: 2,
        baseDelayMs: 10,
        maxDelayMs: 15,
        flushIntervalMs: 60_000,
      },
    });

    assert.equal(chunk0PostCount, 2, "chunk 0 should exhaust initial 2 attempts");
    assert.equal(
      chunk0SavedBeforeChunk2,
      true,
      "healthy HTTP 200 on chunk 1 must immediately re-enable and persist chunk 0 before final drain",
    );
    assert.equal(result.savedSegments, 3);
    assert.equal(result.queuedSegments, 0);
    assert.equal(result.unpersistedSegments ?? 0, 0);
    assert.deepEqual(
      await journal.listPendingForClassroom("cls-healthy-reset"),
      [],
    );
  } finally {
    journal.close();
    globalThis.fetch = origFetch;
    env.restore();
  }
});

test("runRecordsMediaImport cancels immediately when AbortSignal fires during drain cooldown sleep", async () => {
  const { runRecordsMediaImport } = await loadRecordsMediaImport();
  const origFetch = globalThis.fetch;
  const env = createFakeAudioEnv(2);
  const controller = new AbortController();

  try {
    let postCount = 0;
    let first503At = 0;

    globalThis.fetch = async (url, init) => {
      const path = String(url);
      if (path === "/api/classrooms" && init?.method === "POST") {
        return new Response(
          JSON.stringify({ id: "cls-abort-cooldown", title: "Abort Cooldown" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/gemini/transcribe") {
        return new Response(
          JSON.stringify({ text: "Abort during long Retry-After cooldown." }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/translate") {
        return new Response(JSON.stringify({ error: "translation disabled" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path === "/api/classrooms/cls-abort-cooldown/segments") {
        postCount++;
        first503At = Date.now();
        setTimeout(() => controller.abort(), 30);
        return new Response(JSON.stringify({ error: "offline" }), {
          status: 503,
          headers: {
            "Content-Type": "application/json",
            "Retry-After": "10",
          },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const result = await runRecordsMediaImport({
      file: env.file,
      title: "Abort Cooldown",
      settings: baseImportSettings,
      signal: controller.signal,
      onProgress: () => {},
      saveRetry: {
        maxAttempts: 4,
        baseDelayMs: 5000,
        maxDelayMs: 5000,
        flushIntervalMs: 60_000,
      },
    });
    const elapsed = Date.now() - first503At;

    assert.equal(result.phase, "cancelled");
    assert.equal(result.cancelled, true);
    assert.equal(postCount, 1);
    assert.ok(
      elapsed < 2000,
      `expected immediate cancellation during 10s cooldown sleep, took ${elapsed}ms`,
    );
  } finally {
    globalThis.fetch = origFetch;
    env.restore();
  }
});

test("runRecordsMediaImport bounds recovery resets for a deterministic single-segment HTTP 500", async () => {
  const { runRecordsMediaImport, createSegmentJournal } =
    await loadRecordsMediaImport();
  const origFetch = globalThis.fetch;
  // 90s -> 6 chunks (offsets 0, 17000, 34000, 51000, 68000, 85000)
  const env = createFakeAudioEnv(90);
  const journal = createSegmentJournal(null);

  try {
    let chunkIdx = 0;
    let badSegment500Count = 0;
    const savedOffsets = new Set();
    const countWaiters = [];
    const waitFor500Count = (target) =>
      badSegment500Count >= target
        ? Promise.resolve()
        : new Promise((resolve) => {
            countWaiters.push({ target, resolve });
          });

    globalThis.fetch = async (url, init) => {
      const path = String(url);
      if (path === "/api/classrooms" && init?.method === "POST") {
        return new Response(
          JSON.stringify({ id: "cls-bounded-500", title: "Bounded 500" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/gemini/transcribe") {
        const idx = chunkIdx++;
        // Gate each healthy chunk until the bad chunk finishes its current retry budget
        // so each healthy chunk triggers a deterministic recovery cycle regardless of OS timer granularity.
        if (idx === 1) {
          await waitFor500Count(2);
        } else if (idx === 2) {
          await waitFor500Count(4);
        } else if (idx === 3) {
          await waitFor500Count(6);
        }
        return new Response(
          JSON.stringify({ text: `Bounded 500 chunk ${idx + 1}.` }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/translate") {
        return new Response(JSON.stringify({ error: "translation disabled" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path === "/api/classrooms/cls-bounded-500/segments") {
        const payload = JSON.parse(init.body);
        const offsets = payload.segments.map((s) => s.offset_ms);
        if (offsets.includes(0)) {
          badSegment500Count++;
          for (let i = countWaiters.length - 1; i >= 0; i--) {
            if (badSegment500Count >= countWaiters[i].target) {
              const waiter = countWaiters.splice(i, 1)[0];
              waiter.resolve();
            }
          }
          return new Response(
            JSON.stringify({ error: "deterministic server bug for chunk 0" }),
            { status: 500, headers: { "Content-Type": "application/json" } },
          );
        }
        for (const seg of payload.segments) {
          savedOffsets.add(seg.offset_ms);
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
      title: "Bounded 500",
      settings: baseImportSettings,
      signal: new AbortController().signal,
      onProgress: () => {},
      journal,
      saveRetry: {
        maxAttempts: 2,
        maxRecoveryResets: 2,
        baseDelayMs: 5,
        maxDelayMs: 10,
        flushIntervalMs: 60_000,
      },
    });

    // Initial 2 attempts + 2 bounded recovery resets * 2 attempts = 6 max (never O(chunks * maxAttempts))
    assert.equal(
      badSegment500Count,
      6,
      `expected deterministic 500 segment to stop after (1 + 2) * 2 = 6 attempts, saw ${badSegment500Count}`,
    );
    assert.equal(result.savedSegments, 5, "all 5 healthy chunks should persist");
    assert.equal(savedOffsets.size, 5);
    assert.equal(result.queuedSegments, 1, "bad chunk should remain in journal");
    const pending = await journal.listPendingForClassroom("cls-bounded-500");
    assert.equal(pending.length, 1);
    assert.equal(pending[0].segment.offset_ms, 0);
  } finally {
    journal.close();
    globalThis.fetch = origFetch;
    env.restore();
  }
});

test("runRecordsMediaImport immediately schedules recovery flush when a deferred HTTP 200 batch resets exhausted items", async () => {
  const realSegmentSyncUrl = asModule(await compile("../lib/segment-sync.ts"));
  let firstSegmentId = null;
  globalThis.__deferredGroupTestHook = (parts) => {
    if (!firstSegmentId && parts[0]) {
      firstSegmentId = parts[0].id;
      return parts;
    }
    if (parts[0] && parts[0].offset_ms === 17000 && firstSegmentId) {
      return parts.map((part) => ({
        ...part,
        translation_group: [firstSegmentId],
      }));
    }
    return parts;
  };
  const wrappedSegmentSyncUrl = asModule(`
    import { splitFinalizedUtterance as realSplit } from ${JSON.stringify(realSegmentSyncUrl)};
    export function splitFinalizedUtterance(...args) {
      const parts = realSplit(...args);
      return globalThis.__deferredGroupTestHook ? globalThis.__deferredGroupTestHook(parts) : parts;
    }
  `);

  const { runRecordsMediaImport, createSegmentJournal } =
    await loadRecordsMediaImport({ segmentSyncUrl: wrappedSegmentSyncUrl });
  const origFetch = globalThis.fetch;
  // 40s -> 3 chunks (offsets 0, 17000, 34000)
  const env = createFakeAudioEnv(40);
  const journal = createSegmentJournal(null);

  try {
    let chunkIdx = 0;
    let chunk0FailCount = 0;
    let sawDeferredChunk1Post = false;
    let chunk0And1SavedBeforeChunk2 = false;
    let chunk2Transcribed = false;
    let resolveChunk0Exhausted;
    const chunk0ExhaustedPromise = new Promise((resolve) => {
      resolveChunk0Exhausted = resolve;
    });
    let resolveRecovered;
    const recoveredPromise = new Promise((resolve) => {
      resolveRecovered = resolve;
    });

    globalThis.fetch = async (url, init) => {
      const path = String(url);
      if (path === "/api/classrooms" && init?.method === "POST") {
        return new Response(
          JSON.stringify({ id: "cls-deferred-recovery", title: "Deferred Recovery" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/gemini/transcribe") {
        const idx = chunkIdx++;
        if (idx === 1) {
          // Wait for chunk 0 to exhaust maxAttempts=2
          await chunk0ExhaustedPromise;
        }
        if (idx === 2) {
          // Hold chunk 2 open to prove deferred HTTP 200 on chunk 1 immediately flushes chunk 0+1
          await Promise.race([
            recoveredPromise,
            new Promise((r) => setTimeout(r, 5000)),
          ]);
          chunk2Transcribed = true;
        }
        return new Response(
          JSON.stringify({ text: `Deferred recovery chunk ${idx + 1}.` }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/translate") {
        return new Response(JSON.stringify({ error: "translation disabled" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path === "/api/classrooms/cls-deferred-recovery/segments") {
        const payload = JSON.parse(init.body);
        const offsets = payload.segments.map((s) => s.offset_ms);
        if (offsets.includes(0) && chunk0FailCount < 2) {
          chunk0FailCount++;
          if (chunk0FailCount === 2) {
            resolveChunk0Exhausted();
          }
          return new Response(JSON.stringify({ error: "transient 503" }), {
            status: 503,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (offsets.length === 1 && offsets[0] === 17000) {
          sawDeferredChunk1Post = true;
        }
        if (offsets.includes(0) && offsets.includes(17000)) {
          if (!chunk2Transcribed) {
            chunk0And1SavedBeforeChunk2 = true;
          }
          resolveRecovered();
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
      title: "Deferred Recovery",
      settings: baseImportSettings,
      signal: new AbortController().signal,
      onProgress: () => {},
      journal,
      saveRetry: {
        maxAttempts: 2,
        baseDelayMs: 10,
        maxDelayMs: 15,
        flushIntervalMs: 60_000,
      },
    });

    assert.equal(chunk0FailCount, 2, "chunk 0 should exhaust initial 2 attempts");
    assert.equal(
      sawDeferredChunk1Post,
      true,
      "chunk 1 should first POST alone as a deferred batch",
    );
    assert.equal(
      chunk0And1SavedBeforeChunk2,
      true,
      "deferred HTTP 200 must immediately trigger recovery flush for chunk 0 + chunk 1 before flushTimer or chunk 2",
    );
    assert.equal(result.savedSegments, 3);
    assert.equal(result.queuedSegments, 0);
    assert.deepEqual(
      await journal.listPendingForClassroom("cls-deferred-recovery"),
      [],
    );
  } finally {
    delete globalThis.__deferredGroupTestHook;
    journal.close();
    globalThis.fetch = origFetch;
    env.restore();
  }
});

test("runRecordsMediaImport drainWithRetry re-checks cooldown when cooldownWakeTimer extends saveCooldownUntil", async () => {
  const { runRecordsMediaImport, createSegmentJournal } =
    await loadRecordsMediaImport();
  const origFetch = globalThis.fetch;
  // 40s -> 3 chunks: chunks 0+1 form a cross-chunk sentence that triggers onRefined
  // while chunk 2 holds finalizePendingSaves open so cooldownWakeTimer remains armed.
  const env = createFakeAudioEnv(40);
  const journal = createSegmentJournal(null);

  try {
    const chunkTexts = [
      "Although the gradient converges,",
      "we still need a bounded step size.",
      "Final chunk completes after recovery.",
    ];
    let chunkIdx = 0;
    let postCount = 0;
    let refineCommitCalls = 0;
    let post2EndedAt = 0;
    let post3StartedAt = 0;
    let resolvePost3Started;
    const post3StartedPromise = new Promise((resolve) => {
      resolvePost3Started = resolve;
    });

    globalThis.fetch = async (url, init) => {
      const path = String(url);
      if (path === "/api/classrooms" && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            id: "cls-drain-recheck",
            title: "Drain Cooldown Recheck",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/gemini/transcribe") {
        const idx = chunkIdx++;
        if (idx === 1) {
          await new Promise((r) => setTimeout(r, 10));
        }
        if (idx === 2) {
          // Hold final chunk open so finalizePendingSaves does not clear cooldownWakeTimer
          // while onRefined's drainWithRetry is racing against cooldownWakeTimer.
          await Promise.race([
            post3StartedPromise,
            new Promise((r) => setTimeout(r, 5000)),
          ]);
        }
        return new Response(
          JSON.stringify({ text: chunkTexts[idx] ?? "" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (path === "/api/translate") {
        const body = JSON.parse(init.body);
        return new Response(
          JSON.stringify({ translation: `译文：${body.text}` }),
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
      if (path === "/api/classrooms/cls-drain-recheck/refine") {
        refineCommitCalls++;
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path === "/api/classrooms/cls-drain-recheck/segments") {
        postCount++;
        if (postCount === 1) {
          return new Response(JSON.stringify({ error: "initial 503" }), {
            status: 503,
            headers: {
              "Content-Type": "application/json",
              "Retry-After": "0.12",
            },
          });
        }
        if (postCount === 2) {
          // Hold POST #2 open briefly so drainWithRetry wakes while activeFlush is in flight,
          // then extend saveCooldownUntil with a fresh Retry-After window.
          await new Promise((r) => setTimeout(r, 30));
          post2EndedAt = Date.now();
          return new Response(
            JSON.stringify({ error: "extended 503 cooldown" }),
            {
              status: 503,
              headers: {
                "Content-Type": "application/json",
                "Retry-After": "0.25",
              },
            },
          );
        }
        if (postCount === 3) {
          post3StartedAt = Date.now();
          resolvePost3Started();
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
      title: "Drain Cooldown Recheck",
      settings: baseImportSettings,
      signal: new AbortController().signal,
      onProgress: () => {},
      journal,
      saveRetry: {
        maxAttempts: 4,
        baseDelayMs: 40,
        maxDelayMs: 400,
        flushIntervalMs: 60_000,
      },
    });

    assert.equal(result.phase, "completed");
    assert.equal(result.savedSegments, 3);
    assert.equal(result.queuedSegments, 0);
    assert.ok(
      refineCommitCalls >= 1,
      "expected onRefined to run pre-refinement drainWithRetry",
    );
    assert.ok(postCount >= 3, `expected at least 3 POSTs, saw ${postCount}`);
    const gapAfterPost2 = post3StartedAt - post2EndedAt;
    assert.ok(
      gapAfterPost2 >= 210,
      `expected drainWithRetry to honor extended 250ms Retry-After after POST #2, saw gap=${gapAfterPost2}ms`,
    );
  } finally {
    journal.close();
    globalThis.fetch = origFetch;
    env.restore();
  }
});

test("transcribeMediaChunks overlaps slow calls up to concurrency=3, commits out-of-order results in ascending order with overlap trimming, silence reset, and monotonic progress", async () => {
  const makeChunk = (index, total, hasOverlap) => ({
    index,
    total,
    startSample: index * 1600,
    endSample: (index + 1) * 1600,
    offsetMs: index * 17000,
    hasOverlap,
    pcm: new Uint8Array(3200).fill(index + 1),
  });
  const chunks = Array.from({ length: 6 }, (_, i) =>
    makeChunk(i, 6, i > 0),
  );

  // Staggered delays force out-of-order completion (e.g. 2 before 1 before 0, 5 before 4 before 3)
  const delaysMs = [60, 35, 10, 55, 25, 10];
  const responses = [
    {
      text: "Alpha beta gamma.",
      turns: [{ speaker: "speaker_1", text: "Alpha beta gamma." }],
    },
    {
      text: "beta gamma. Delta epsilon.",
      turns: [
        { speaker: "speaker_1", text: "beta gamma." },
        { speaker: "speaker_2", text: "Delta epsilon." },
      ],
    },
    {
      text: "Delta epsilon. Zeta eta.",
      turns: [{ speaker: "speaker_2", text: "Delta epsilon. Zeta eta." }],
    },
    // Chunk 3 is silence -> must invalidate overlapAnchor and overlapAnchorTurns
    { text: "", turns: [] },
    // Chunk 4 repeats "Zeta eta." after silence -> must NOT be trimmed
    {
      text: "Zeta eta. Theta iota.",
      turns: [{ speaker: "speaker_2", text: "Zeta eta. Theta iota." }],
    },
    // Chunk 5 overlaps with chunk 4 -> must trim "Theta iota."
    {
      text: "Theta iota. Kappa lambda.",
      turns: [{ speaker: "speaker_2", text: "Theta iota. Kappa lambda." }],
    },
  ];

  // Map each encoded chunk back to its index via unique PCM fill byte
  const b64ToIndex = new Map(
    chunks.map((c, idx) => [wavBase64([c.pcm], IMPORT_SAMPLE_RATE), idx]),
  );

  let inFlight = 0;
  let peakInFlight = 0;
  const finishOrder = [];
  const emitted = [];
  const progressEvents = [];

  const summary = await transcribeMediaChunks({
    chunks,
    transcribe: async (audioBase64) => {
      const idx = b64ToIndex.get(audioBase64);
      assert.notEqual(idx, undefined);
      inFlight++;
      if (inFlight > peakInFlight) peakInFlight = inFlight;
      try {
        await new Promise((r) => setTimeout(r, delaysMs[idx]));
        finishOrder.push(idx);
        return responses[idx];
      } finally {
        inFlight--;
      }
    },
    onChunkTranscript: (result) => {
      emitted.push(result);
    },
    onProgress: (info) => {
      progressEvents.push(info);
    },
  });

  // Fails if transcribeMediaChunks reverts to serial execution
  assert.equal(
    peakInFlight,
    3,
    `expected peak in-flight concurrency of 3 for 6-chunk input, got ${peakInFlight}`,
  );
  // Confirm responses actually finished out of order
  assert.notDeepEqual(finishOrder, [0, 1, 2, 3, 4, 5]);
  assert.equal(summary.cancelled, false);
  assert.equal(summary.completedChunks, 6);
  assert.equal(summary.totalChunks, 6);
  assert.equal(summary.emittedCount, 5);

  // Strict ascending chunkIndex order with accurate overlap trimming and silence invalidation
  assert.deepEqual(
    emitted.map((e) => ({
      chunkIndex: e.chunkIndex,
      offsetMs: e.offsetMs,
      text: e.text,
    })),
    [
      { chunkIndex: 1, offsetMs: 0, text: "Alpha beta gamma." },
      { chunkIndex: 2, offsetMs: 17000, text: "Delta epsilon." },
      { chunkIndex: 3, offsetMs: 34000, text: "Zeta eta." },
      { chunkIndex: 5, offsetMs: 68000, text: "Zeta eta. Theta iota." },
      { chunkIndex: 6, offsetMs: 85000, text: "Kappa lambda." },
    ],
  );

  // Monotonic onProgress updates
  assert.ok(progressEvents.length >= 6);
  for (let i = 1; i < progressEvents.length; i++) {
    assert.ok(
      progressEvents[i].completedChunks >= progressEvents[i - 1].completedChunks,
      "completedChunks must be monotonic",
    );
    assert.ok(
      progressEvents[i].currentChunk >= progressEvents[i - 1].currentChunk,
      "currentChunk must be monotonic",
    );
    assert.ok(
      progressEvents[i].totalChunks >= progressEvents[i - 1].totalChunks,
      "totalChunks must be monotonic",
    );
  }
  const lastProgress = progressEvents[progressEvents.length - 1];
  assert.equal(lastProgress.completedChunks, 6);
  assert.equal(lastProgress.currentChunk, 6);
  assert.equal(lastProgress.totalChunks, 6);
});

test("transcribeMediaChunks aborts sibling in-flight calls and stops pulling on fatal error or AbortSignal, shares 429 cooldown, enforces buffer backpressure, and clamps concurrency", async () => {
  const makeChunk = (index, total) => ({
    index,
    total,
    startSample: index * 1600,
    endSample: (index + 1) * 1600,
    offsetMs: index * 17000,
    hasOverlap: index > 0,
    pcm: new Uint8Array(3200).fill((index % 250) + 1),
  });

  // 1. Fatal non-retryable error aborts sibling in-flight requests and stops pulling new chunks
  {
    let pulled = 0;
    async function* lazyChunks() {
      for (let i = 0; i < 6; i++) {
        pulled++;
        yield makeChunk(i, 6);
      }
    }
    const siblingSignals = [];
    let callIdx = 0;
    let emittedCount = 0;

    await assert.rejects(
      () =>
        transcribeMediaChunks({
          chunks: lazyChunks(),
          concurrency: 3,
          transcribe: async (_b64, _prev, reqSignal) => {
            const myIdx = callIdx++;
            siblingSignals.push(reqSignal);
            if (myIdx === 1) {
              await new Promise((r) => setTimeout(r, 15));
              const err = new Error("Forbidden");
              err.status = 401;
              throw err;
            }
            // Wait until aborted by sibling fatal error
            await new Promise((resolve, reject) => {
              if (reqSignal?.aborted) {
                reject(new DOMException("Aborted", "AbortError"));
                return;
              }
              reqSignal?.addEventListener(
                "abort",
                () => reject(new DOMException("Aborted", "AbortError")),
                { once: true },
              );
            });
            return `Chunk ${myIdx}`;
          },
          onChunkTranscript: () => {
            emittedCount++;
          },
        }),
      /Forbidden/,
    );

    assert.equal(pulled, 3, "must not pull additional chunks after fatal error");
    assert.equal(emittedCount, 0, "must not leak partial commits after fatal error");
    assert.equal(siblingSignals.length, 3);
    assert.ok(
      siblingSignals.every((s) => s?.aborted === true),
      "all sibling signals must be aborted on fatal error",
    );
  }

  // 2. Caller AbortSignal aborts all sibling in-flight requests immediately
  {
    let pulled = 0;
    async function* lazyChunks() {
      for (let i = 0; i < 6; i++) {
        pulled++;
        yield makeChunk(i, 6);
      }
    }
    const controller = new AbortController();
    const siblingSignals = [];
    let resolveThreeInFlight;
    const threeInFlight = new Promise((r) => {
      resolveThreeInFlight = r;
    });
    let emittedCount = 0;

    const runPromise = transcribeMediaChunks({
      chunks: lazyChunks(),
      concurrency: 3,
      signal: controller.signal,
      transcribe: async (_b64, _prev, reqSignal) => {
        siblingSignals.push(reqSignal);
        if (siblingSignals.length === 3) {
          resolveThreeInFlight();
        }
        await new Promise((resolve, reject) => {
          if (reqSignal?.aborted) {
            reject(new DOMException("Aborted", "AbortError"));
            return;
          }
          reqSignal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
        return "Should not commit";
      },
      onChunkTranscript: () => {
        emittedCount++;
      },
    });

    await threeInFlight;
    controller.abort();
    const summary = await runPromise;

    assert.equal(summary.cancelled, true);
    assert.equal(pulled, 3, "must stop pulling new chunks immediately on caller abort");
    assert.equal(emittedCount, 0, "must not leak partial transcripts after abort");
    assert.ok(
      siblingSignals.every((s) => s?.aborted === true),
      "all sibling in-flight signals must be aborted on caller abort",
    );
  }

  // 3. Shared 429 Retry-After cooldown makes sibling slots wait before dispatching new requests
  {
    const chunks = Array.from({ length: 4 }, (_, i) => makeChunk(i, 4));
    const b64ToIndex = new Map(
      chunks.map((c, idx) => [wavBase64([c.pcm], IMPORT_SAMPLE_RATE), idx]),
    );
    const sleepCalls = [];
    let chunk0Attempts = 0;
    const emitted = [];

    const summary = await transcribeMediaChunks({
      chunks,
      concurrency: 2,
      random: () => 0,
      sleep: async (ms) => {
        sleepCalls.push(ms);
        await new Promise((r) => setTimeout(r, 15));
      },
      transcribe: async (b64) => {
        const idx = b64ToIndex.get(b64);
        if (idx === 0 && chunk0Attempts === 0) {
          chunk0Attempts++;
          const err = new Error("Rate limited");
          err.status = 429;
          err.retryAfter = "1";
          throw err;
        }
        if (idx === 0) {
          chunk0Attempts++;
          return "Chunk 0 recovered.";
        }
        if (idx === 1) {
          // Finishes quickly so slot 2 pulls chunk 2 while chunk 0's 429 cooldown is active
          await new Promise((r) => setTimeout(r, 5));
          return "Chunk 1 done.";
        }
        return `Chunk ${idx} done.`;
      },
      onChunkTranscript: (r) => emitted.push(r),
    });

    assert.equal(summary.cancelled, false);
    assert.equal(summary.completedChunks, 4);
    assert.deepEqual(
      emitted.map((e) => e.chunkIndex),
      [1, 2, 3, 4],
    );
    // Both chunk 0 retry (1000ms) and sibling chunk 2 dispatch (~995ms) must honor the shared cooldown
    assert.ok(
      sleepCalls.length >= 2,
      `expected sibling slot to wait for shared 429 cooldown, saw sleepCalls=${JSON.stringify(sleepCalls)}`,
    );
    assert.equal(sleepCalls[0], 1000);
    assert.ok(sleepCalls[1] > 0 && sleepCalls[1] <= 1000);
  }

  // 4. Lazy pull backpressure caps pending reorder buffer at concurrency * 2
  {
    let pulled = 0;
    async function* lazyChunks() {
      for (let i = 0; i < 8; i++) {
        pulled++;
        yield makeChunk(i, 8);
      }
    }
    let releaseChunk0;
    const chunk0Gate = new Promise((r) => {
      releaseChunk0 = r;
    });
    let callIdx = 0;
    const emitted = [];

    const runPromise = transcribeMediaChunks({
      chunks: lazyChunks(),
      concurrency: 2, // maxBufferSize = 4
      transcribe: async () => {
        const idx = callIdx++;
        if (idx === 0) {
          await chunk0Gate;
        } else {
          await new Promise((r) => setTimeout(r, 2));
        }
        return `Chunk ${idx}`;
      },
      onChunkTranscript: (r) => emitted.push(r),
    });

    // Give workers time to finish chunks 1..4 into completedBuffer (size 4 === concurrency * 2)
    await new Promise((r) => setTimeout(r, 40));
    // Chunk 0 is active (1 slot) and chunks 1..4 fill the 4-entry reorder buffer -> total pulled = 5
    assert.equal(
      pulled,
      5,
      `expected lazy pull to pause once reorder buffer reaches concurrency*2 (4), pulled=${pulled}`,
    );

    releaseChunk0();
    const summary = await runPromise;
    assert.equal(summary.completedChunks, 8);
    assert.equal(pulled, 8);
    assert.deepEqual(
      emitted.map((e) => e.chunkIndex),
      [1, 2, 3, 4, 5, 6, 7, 8],
    );
  }

  // 5. concurrency <= 1 clamps to 1 and preserves strict serial execution
  {
    const chunks = Array.from({ length: 3 }, (_, i) => makeChunk(i, 3));
    let inFlight = 0;
    let peakInFlight = 0;
    const seenPrev = [];

    const summary = await transcribeMediaChunks({
      chunks,
      concurrency: 0, // must clamp to 1
      transcribe: async (_b64, prev) => {
        inFlight++;
        if (inFlight > peakInFlight) peakInFlight = inFlight;
        seenPrev.push(prev);
        await new Promise((r) => setTimeout(r, 10));
        inFlight--;
        return `Segment ${seenPrev.length}.`;
      },
    });

    assert.equal(summary.completedChunks, 3);
    assert.equal(peakInFlight, 1, "concurrency: 0 must clamp to serial (1)");
    assert.equal(seenPrev[0], undefined);
    assert.match(seenPrev[1] ?? "", /Segment 1/);
    assert.match(seenPrev[2] ?? "", /Segment 2/);
  }
});