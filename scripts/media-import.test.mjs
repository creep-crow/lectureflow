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

async function loadRecordsMediaImport() {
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
      .replace(
        'from "./abortable-sleep"',
        "from " + JSON.stringify(abortableSleepUrl),
      )
      .replace('from "./classroom-client"', "from " + JSON.stringify(clientUrl))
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
      'from "@/lib/translation-key-pool"',
      "from " + JSON.stringify(keyPoolUrl),
    )
    .replace(
      'from "@/lib/translation-request"',
      "from " + JSON.stringify(translationRequestUrl),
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
