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
const chunksUrl = asModule(
  (await compile("../lib/gemini-chunks.ts"))
    .replace('from "./mic-capture"', "from " + JSON.stringify(micUrl))
    .replace('from "./retry-after"', "from " + JSON.stringify(retryAfterUrl)),
);
const { MAX_JOB_PCM_BYTES, wavBase64 } = await import(chunksUrl);
const mediaImport = await import(
  asModule(
    (await compile("../lib/media-import.ts"))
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
