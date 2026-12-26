import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import ts from "typescript";

const require = createRequire(import.meta.url);

function asModule(code) {
  return `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`;
}

async function compileTs(relPath, replacements = [], jsx = false) {
  const src = await readFile(new URL(relPath, import.meta.url), "utf8");
  let code = ts.transpileModule(src, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
      jsx: jsx ? ts.JsxEmit.React : ts.JsxEmit.Preserve,
    },
  }).outputText;
  if (jsx && !/\bimport\s+React\b/.test(code)) {
    code = `import React from "react";\n${code}`;
  }
  for (const [from, to] of replacements) {
    code = code.replaceAll(from, to);
  }
  return code;
}

let cachedModules = null;
async function loadAudioModules() {
  if (cachedModules) return cachedModules;

  const timelineUrl = asModule(await compileTs("../lib/audio-timeline.ts"));
  const idbHelpersUrl = asModule(await compileTs("../lib/idb-helpers.ts"));
  const audioStoreUrl = asModule(
    await compileTs("../lib/audio-store.ts", [
      ['from "./idb-helpers"', `from ${JSON.stringify(idbHelpersUrl)}`],
      ['from "./audio-timeline"', `from ${JSON.stringify(timelineUrl)}`],
    ]),
  );
  const recorderUrl = asModule(
    await compileTs("../lib/live-audio-recorder.ts", [
      ['from "./audio-store"', `from ${JSON.stringify(audioStoreUrl)}`],
      ['from "./audio-timeline"', `from ${JSON.stringify(timelineUrl)}`],
    ]),
  );

  const [timeline, audioStore, recorder] = await Promise.all([
    import(timelineUrl),
    import(audioStoreUrl),
    import(recorderUrl),
  ]);
  cachedModules = { timeline, audioStore, recorder };
  return cachedModules;
}

test("audio-timeline maps pause/resume timeline segments accurately in both directions", async () => {
  const { timeline } = await loadAudioModules();

  // Session 0: recorded 0..30s (timeline 0..30s)
  // Paused from 30s to 50s (20s pause gap)
  // Session 1: recorded 50s..80s (audio 30s..60s, sessionOffset 0..30s)
  const segments = [
    {
      sessionIndex: 0,
      timelineStartMs: 0,
      timelineEndMs: 30_000,
      audioStartMs: 0,
      durationMs: 30_000,
      mimeType: "audio/webm;codecs=opus",
      startChunkIndex: 0,
      endChunkIndex: 5,
    },
    {
      sessionIndex: 1,
      timelineStartMs: 50_000,
      timelineEndMs: 80_000,
      audioStartMs: 30_000,
      durationMs: 30_000,
      mimeType: "audio/webm;codecs=opus",
      startChunkIndex: 6,
      endChunkIndex: 11,
    },
  ];

  // Midpoint of session 0
  assert.deepEqual(timeline.timelineMsToPlaybackPosition(12_500, segments), {
    sessionIndex: 0,
    sessionOffsetMs: 12_500,
    virtualAudioMs: 12_500,
  });

  // Inside pause gap -> snaps to start of session 1
  assert.deepEqual(timeline.timelineMsToPlaybackPosition(40_000, segments), {
    sessionIndex: 1,
    sessionOffsetMs: 0,
    virtualAudioMs: 30_000,
  });

  // Midpoint of session 1 (timeline 65s -> 15s into session 1, 45s total audio)
  assert.deepEqual(timeline.timelineMsToPlaybackPosition(65_000, segments), {
    sessionIndex: 1,
    sessionOffsetMs: 15_000,
    virtualAudioMs: 45_000,
  });

  // Reverse mapping: session 1 @ 15s -> timeline 65s
  assert.equal(
    timeline.playbackPositionToTimelineMs(1, 15_000, segments),
    65_000,
  );

  // Virtual audio ms -> session position
  assert.deepEqual(timeline.virtualAudioMsToSessionPosition(45_000, segments), {
    sessionIndex: 1,
    sessionOffsetMs: 15_000,
    virtualAudioMs: 45_000,
  });
  assert.equal(timeline.totalAudioDurationMs(segments, 0), 60_000);
});

test("audio-timeline finds active segment, cycles playback speeds, and guards keyboard shortcuts", async () => {
  const { timeline } = await loadAudioModules();

  const segs = [
    { id: "s1", offset_ms: 0 },
    { id: "s2", offset_ms: 10_000 },
    { id: "s3", offset_ms: 25_000 },
  ];
  assert.equal(timeline.findActiveSegmentId(segs, 0), "s1");
  assert.equal(timeline.findActiveSegmentId(segs, 9_500), "s1");
  assert.equal(timeline.findActiveSegmentId(segs, 10_000), "s2");
  assert.equal(timeline.findActiveSegmentId(segs, 40_000), "s3");
  assert.equal(timeline.findActiveSegmentId([], 5_000), null);

  assert.equal(timeline.nextPlaybackSpeed(0.75), 1);
  assert.equal(timeline.nextPlaybackSpeed(1), 1.25);
  assert.equal(timeline.nextPlaybackSpeed(1.25), 1.5);
  assert.equal(timeline.nextPlaybackSpeed(1.5), 2);
  assert.equal(timeline.nextPlaybackSpeed(2), 0.75);

  assert.equal(
    timeline.shouldHandleAudioShortcut({
      key: " ",
      code: "Space",
      target: { tagName: "TEXTAREA" },
      metaKey: false,
      ctrlKey: false,
      altKey: false,
    }),
    false,
  );
  assert.equal(
    timeline.shouldHandleAudioShortcut({
      key: "ArrowRight",
      target: { tagName: "INPUT" },
      metaKey: false,
      ctrlKey: false,
      altKey: false,
    }),
    false,
  );
  assert.equal(
    timeline.shouldHandleAudioShortcut({
      key: " ",
      code: "Space",
      target: { tagName: "DIV", isContentEditable: true },
      metaKey: false,
      ctrlKey: false,
      altKey: false,
    }),
    false,
  );
  assert.equal(
    timeline.shouldHandleAudioShortcut({
      key: " ",
      code: "Space",
      target: { tagName: "DIV", isContentEditable: false },
      metaKey: true,
      ctrlKey: false,
      altKey: false,
    }),
    false,
  );
  assert.equal(
    timeline.shouldHandleAudioShortcut({
      key: " ",
      code: "Space",
      target: { tagName: "DIV", isContentEditable: false },
      metaKey: false,
      ctrlKey: false,
      altKey: false,
    }),
    true,
  );
  assert.equal(
    timeline.shouldHandleAudioShortcut({
      key: "ArrowLeft",
      target: { tagName: "DIV", isContentEditable: false },
      metaKey: false,
      ctrlKey: false,
      altKey: false,
    }),
    true,
  );

  assert.equal(timeline.audioFileExtension("audio/webm;codecs=opus"), ".webm");
  assert.equal(timeline.audioFileExtension("audio/mp4"), ".m4a");
  assert.equal(timeline.audioFileExtension("audio/mpeg"), ".mp3");
  assert.equal(timeline.audioFileExtension("", "lecture.wav"), ".wav");
});

test("audio-store persists ordered live chunks, imported media blobs, enforces 200MB cap, and deletes cleanly", async () => {
  const { audioStore } = await loadAudioModules();
  const store = audioStore.createMemoryAudioStore();

  const r0 = await store.appendLiveChunk({
    classroomId: "cls-1",
    sessionIndex: 0,
    blob: new Blob(["hello-"], { type: "audio/webm;codecs=opus" }),
    mimeType: "audio/webm;codecs=opus",
    timelineStartMs: 0,
    timelineEndMs: 5_000,
    audioStartMs: 0,
    durationMs: 5_000,
  });
  assert.equal(r0.ok, true);

  const r1 = await store.appendLiveChunk({
    classroomId: "cls-1",
    sessionIndex: 0,
    blob: new Blob(["world"], { type: "audio/webm;codecs=opus" }),
    mimeType: "audio/webm;codecs=opus",
    timelineStartMs: 0,
    timelineEndMs: 10_000,
    audioStartMs: 0,
    durationMs: 10_000,
  });
  assert.equal(r1.ok, true);

  const r2 = await store.appendLiveChunk({
    classroomId: "cls-1",
    sessionIndex: 1,
    blob: new Blob(["resumed"], { type: "audio/webm;codecs=opus" }),
    mimeType: "audio/webm;codecs=opus",
    timelineStartMs: 20_000,
    timelineEndMs: 24_000,
    audioStartMs: 10_000,
    durationMs: 4_000,
  });
  assert.equal(r2.ok, true);

  const loaded = await store.getClassroomAudio("cls-1");
  assert.ok(loaded);
  assert.equal(loaded.sessions.length, 2);
  assert.equal(await loaded.sessions[0].blob.text(), "hello-world");
  assert.equal(await loaded.sessions[1].blob.text(), "resumed");
  assert.equal(loaded.meta.timelineSegments.length, 2);

  // Save imported media blob for another classroom
  const imported = await store.saveMediaBlob({
    classroomId: "cls-2",
    blob: new Blob(["mp3-bytes"], { type: "audio/mpeg" }),
    source: "import",
    fileName: "lecture.mp3",
    mimeType: "audio/mpeg",
    durationMs: 120_000,
  });
  assert.equal(imported.ok, true);

  // Enforce 200MB size cap without throwing
  const oversizedBlob = {
    size: audioStore.MAX_AUDIO_STORE_BYTES + 1,
    type: "audio/mp4",
  };
  const rejected = await store.saveMediaBlob({
    classroomId: "cls-3",
    blob: oversizedBlob,
    source: "import",
    fileName: "huge.mp4",
    mimeType: "audio/mp4",
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, "limit");

  // Delete cls-1 while keeping cls-2 intact
  await store.deleteClassroomAudio("cls-1");
  assert.equal(await store.getClassroomAudio("cls-1"), null);
  const stillThere = await store.getClassroomAudio("cls-2");
  assert.ok(stillThere);
  assert.equal(await stillThere.sessions[0].blob.text(), "mp3-bytes");
});

test("LiveAudioRecorder selects Opus/MP4 fallback at 32kbps, tracks pause/resume segments, and stays non-blocking on quota errors", async () => {
  const { audioStore, recorder } = await loadAudioModules();

  const instances = [];
  class FakeMediaRecorder {
    static isTypeSupported(mime) {
      return mime === "audio/mp4";
    }
    constructor(stream, options) {
      this.stream = stream;
      this.options = options;
      this.mimeType = options?.mimeType || "audio/mp4";
      this.state = "inactive";
      this.ondataavailable = null;
      this.onstop = null;
      this.onerror = null;
      instances.push(this);
    }
    start() {
      this.state = "recording";
    }
    stop() {
      this.state = "inactive";
      this.ondataavailable?.({
        data: new Blob(["chunk-data"], { type: this.mimeType }),
      });
      this.onstop?.();
    }
    requestData() {
      this.ondataavailable?.({
        data: new Blob(["chunk-data"], { type: this.mimeType }),
      });
    }
  }

  assert.equal(
    recorder.selectSupportedAudioMimeType(FakeMediaRecorder),
    "audio/mp4",
  );

  const store = audioStore.createMemoryAudioStore();
  let wallMs = 1_000;
  const warnings = [];
  const live = new recorder.LiveAudioRecorder({
    classroomId: "cls-live",
    store,
    recorderCtor: FakeMediaRecorder,
    now: () => wallMs,
    onWarning: (msg) => warnings.push(msg),
  });

  const fakeStream1 = { id: "stream-1" };
  await live.attachStream(fakeStream1, 0);
  assert.equal(instances.length, 1);
  assert.equal(instances[0].options.audioBitsPerSecond, 32_000);
  assert.equal(instances[0].options.mimeType, "audio/mp4");

  // Record 15s, then pause/stop stream
  wallMs = 16_000;
  instances[0].requestData();
  await live.attachStream(null, 15_000);

  // Simulate 25s pause gap, then resume with new stream at timeline 40s
  wallMs = 41_000;
  const fakeStream2 = { id: "stream-2" };
  await live.attachStream(fakeStream2, 40_000);
  assert.equal(instances.length, 2);

  // Record 15s more and stop
  wallMs = 56_000;
  await live.stop();

  assert.equal(warnings.length, 0);
  const loaded = await store.getClassroomAudio("cls-live");
  assert.ok(loaded);
  assert.equal(loaded.sessions.length, 2);
  assert.equal(loaded.meta.timelineSegments.length, 2);
  assert.equal(loaded.meta.timelineSegments[0].timelineStartMs, 0);
  assert.equal(loaded.meta.timelineSegments[0].durationMs, 15_000);
  assert.equal(loaded.meta.timelineSegments[1].timelineStartMs, 40_000);
  assert.equal(loaded.meta.timelineSegments[1].audioStartMs, 15_000);
  assert.equal(loaded.meta.timelineSegments[1].durationMs, 15_000);

  // Quota failure must emit warning once and never throw
  const quotaWarnings = [];
  const failingStore = {
    async appendLiveChunk() {
      return { ok: false, reason: "quota", message: "本地存储空间不足" };
    },
    async saveMediaBlob() {
      return { ok: false, reason: "quota", message: "本地存储空间不足" };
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
  const liveQuota = new recorder.LiveAudioRecorder({
    classroomId: "cls-quota",
    store: failingStore,
    recorderCtor: FakeMediaRecorder,
    now: () => 1_000,
    onWarning: (msg) => quotaWarnings.push(msg),
  });
  await liveQuota.attachStream(fakeStream1, 0);
  await liveQuota.stop();
  assert.equal(quotaWarnings.length, 1);
  assert.match(quotaWarnings[0], /本地存储空间不足/);
});

test("RecordAudioPlayer, MissingAudioPrompt, and BilingualTranscriptRow render accessible audio controls", async () => {
  const React = require("react");
  const { renderToStaticMarkup } = require("react-dom/server");

  const reactUrl = asModule(`
    import { createRequire } from "node:module";
    const React = createRequire(${JSON.stringify(import.meta.url)})("react");
    export default React;
    export const { Fragment, useState, useRef, useMemo, useCallback, useEffect, useLayoutEffect, memo } = React;
  `);
  const lucideUrl = asModule(`
    import { createRequire } from "node:module";
    const React = createRequire(${JSON.stringify(import.meta.url)})("react");
    function icon(name) {
      return (props) => React.createElement("svg", { "data-icon": name, ...props });
    }
    export const AlertTriangle = icon("alert-triangle");
    export const Languages = icon("languages");
    export const Loader2 = icon("loader-2");
    export const Play = icon("play");
    export const Pause = icon("pause");
    export const RefreshCw = icon("refresh-cw");
    export const RotateCcw = icon("rotate-ccw");
    export const RotateCw = icon("rotate-cw");
    export const Download = icon("download");
    export const Trash2 = icon("trash-2");
    export const Upload = icon("upload");
    export const VolumeX = icon("volume-x");
    export const X = icon("x");
  `);
  const typesUrl = asModule(await compileTs("../lib/classroom-types.ts"));
  const summaryMarkdownStubUrl = asModule(
    `export function collectSummaryMarkdownTextRuns() { return []; }`,
  );
  const searchUrl = asModule(
    await compileTs("../lib/transcript-search.ts", [
      ['from "@/lib/classroom-types"', `from ${JSON.stringify(typesUrl)}`],
      [
        'from "@/lib/summary-markdown"',
        `from ${JSON.stringify(summaryMarkdownStubUrl)}`,
      ],
    ]),
  );
  const mediaImportStubUrl = asModule(
    `export const MEDIA_FILE_ACCEPT = "audio/*,video/*";`,
  );

  const playerUrl = asModule(
    await compileTs(
      "../components/record-audio-player.tsx",
      [
        ['from "react"', `from ${JSON.stringify(reactUrl)}`],
        ['from "lucide-react"', `from ${JSON.stringify(lucideUrl)}`],
        ['from "@/lib/classroom-types"', `from ${JSON.stringify(typesUrl)}`],
        ['from "@/lib/media-import"', `from ${JSON.stringify(mediaImportStubUrl)}`],
      ],
      true,
    ),
  );
  const rowUrl = asModule(
    await compileTs(
      "../components/bilingual-transcript-row.tsx",
      [
        ['from "react"', `from ${JSON.stringify(reactUrl)}`],
        ['from "lucide-react"', `from ${JSON.stringify(lucideUrl)}`],
        ['from "@/lib/classroom-types"', `from ${JSON.stringify(typesUrl)}`],
        ['from "@/lib/transcript-search"', `from ${JSON.stringify(searchUrl)}`],
      ],
      true,
    ),
  );

  const [{ RecordAudioPlayer, MissingAudioPrompt }, { BilingualTranscriptRow }] =
    await Promise.all([import(playerUrl), import(rowUrl)]);

  const playerHtml = renderToStaticMarkup(
    React.createElement(RecordAudioPlayer, {
      playing: true,
      currentTimeMs: 42_000,
      durationMs: 125_000,
      playbackRate: 1.25,
      deleting: false,
      warning: null,
      onDismissWarning() {},
      onTogglePlay() {},
      onSeekMs() {},
      onSkipSeconds() {},
      onCycleSpeed() {},
      onDownload() {},
      onDelete: async () => {},
    }),
  );
  assert.match(playerHtml, /role="region"/);
  assert.match(playerHtml, /aria-label="课堂音频播放器"/);
  assert.match(playerHtml, /aria-label="暂停播放"/);
  assert.match(playerHtml, /aria-label="后退 5 秒"/);
  assert.match(playerHtml, /aria-label="前进 5 秒"/);
  assert.match(playerHtml, /1\.25x/);
  assert.match(playerHtml, /00:42/);
  assert.match(playerHtml, /02:05/);
  assert.match(playerHtml, /aria-label="下载音频"/);
  assert.match(playerHtml, /aria-label="删除本地录音"/);

  const missingHtml = renderToStaticMarkup(
    React.createElement(MissingAudioPrompt, {
      attaching: false,
      warning: null,
      onDismissWarning() {},
      onAttachFile: async () => {},
    }),
  );
  assert.match(missingHtml, /关联本地音频/);
  assert.match(missingHtml, /type="file"/);

  const rowHtml = renderToStaticMarkup(
    React.createElement(BilingualTranscriptRow, {
      segment: {
        id: "seg-1",
        classroom_id: "cls-1",
        seq: 0,
        offset_ms: 42_000,
        english: "Hello world",
        chinese: "你好世界",
        created_at: 1,
      },
      showTranslation: true,
      variant: "archive",
      isAudioActive: true,
      isAudioPlaying: true,
      hasAudio: true,
      onTimestampClick() {},
    }),
  );
  assert.match(rowHtml, /record-transcript is-audio-active/);
  assert.match(rowHtml, /<button type="button" class="record-timestamp-btn is-active"/);
  assert.match(rowHtml, /aria-pressed="true"/);
  assert.match(rowHtml, /00:42/);
  assert.match(rowHtml, /Hello world/);
  assert.match(rowHtml, /你好世界/);

  const multiSessionPlayerHtml = renderToStaticMarkup(
    React.createElement(RecordAudioPlayer, {
      playing: false,
      currentTimeMs: 0,
      durationMs: 120_000,
      playbackRate: 1,
      sessionCount: 2,
      deleting: false,
      warning: null,
      onDismissWarning() {},
      onTogglePlay() {},
      onSeekMs() {},
      onSkipSeconds() {},
      onCycleSpeed() {},
      onDownload() {},
      onDelete: async () => {},
    }),
  );
  assert.match(multiSessionPlayerHtml, /aria-label="分段下载音频（共 2 段）"/);
});

test("audio-store and LiveAudioRecorder degrade gracefully when indexedDB getter throws SecurityError", async () => {
  const { audioStore, recorder } = await loadAudioModules();

  const originalDesc = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    get() {
      const err = new Error("The operation is insecure.");
      err.name = "SecurityError";
      throw err;
    },
  });

  try {
    const store = audioStore.createClassroomAudioStore();
    const warnings = [];
    // Verify default getClassroomAudioStore() path inside LiveAudioRecorder constructor does not throw
    const defaultLive = new recorder.LiveAudioRecorder({
      classroomId: "cls-denied-idb-default",
      recorderCtor: null,
      onWarning: (msg) => warnings.push(msg),
    });
    await defaultLive.attachStream({ id: "mic-default" }, 0);
    await defaultLive.stop();

    const live = new recorder.LiveAudioRecorder({
      classroomId: "cls-denied-idb",
      store,
      recorderCtor: null,
      onWarning: (msg) => warnings.push(msg),
    });

    await live.attachStream({ id: "mic-1" }, 0);
    await live.stop();

    const chunkRes = await store.appendLiveChunk({
      classroomId: "cls-denied-idb",
      sessionIndex: 0,
      blob: new Blob(["audio-bytes"], { type: "audio/webm" }),
      mimeType: "audio/webm",
      timelineStartMs: 0,
      timelineEndMs: 5_000,
      audioStartMs: 0,
      durationMs: 5_000,
    });
    assert.equal(chunkRes.ok, false);
    assert.equal(chunkRes.reason, "unsupported");

    const mediaRes = await store.saveMediaBlob({
      classroomId: "cls-denied-idb",
      blob: new Blob(["mp3-bytes"], { type: "audio/mpeg" }),
      source: "import",
      fileName: "lecture.mp3",
      mimeType: "audio/mpeg",
      durationMs: 30_000,
    });
    assert.equal(mediaRes.ok, false);
    assert.equal(mediaRes.reason, "unsupported");

    assert.equal(await store.getAudioMetadata("cls-denied-idb"), null);
    assert.equal(await store.getClassroomAudio("cls-denied-idb"), null);
    await store.deleteClassroomAudio("cls-denied-idb");
    assert.equal(warnings.length, 0);
  } finally {
    if (originalDesc) {
      Object.defineProperty(globalThis, "indexedDB", originalDesc);
    } else {
      delete globalThis.indexedDB;
    }
  }
});

test("appended imports persist measured durationMs and seek accurately in both session A and session B", async () => {
  const { audioStore, timeline } = await loadAudioModules();
  const store = audioStore.createMemoryAudioStore();

  // Import A with measured duration (60s)
  const resA = await store.saveMediaBlob({
    classroomId: "cls-ab",
    blob: new Blob(["audio-A"], { type: "audio/mpeg" }),
    source: "import",
    fileName: "part-a.mp3",
    mimeType: "audio/mpeg",
    durationMs: 60_000,
    timelineStartMs: 0,
    append: false,
  });
  assert.equal(resA.ok, true);
  assert.equal(resA.sessionIndex, 0);

  // Append B with measured duration (45s) starting at 60s
  const resB = await store.saveMediaBlob({
    classroomId: "cls-ab",
    blob: new Blob(["audio-B"], { type: "audio/mpeg" }),
    source: "import",
    fileName: "part-b.mp3",
    mimeType: "audio/mpeg",
    durationMs: 45_000,
    timelineStartMs: 60_000,
    append: true,
  });
  assert.equal(resB.ok, true);
  assert.equal(resB.sessionIndex, 1);

  const loaded = await store.getClassroomAudio("cls-ab");
  assert.ok(loaded);
  assert.equal(loaded.sessions.length, 2);
  assert.equal(loaded.meta.durationMs, 105_000);
  assert.equal(loaded.meta.timelineSegments[0].audioStartMs, 0);
  assert.equal(loaded.meta.timelineSegments[0].durationMs, 60_000);
  assert.equal(loaded.meta.timelineSegments[1].audioStartMs, 60_000);
  assert.equal(loaded.meta.timelineSegments[1].durationMs, 45_000);

  // Seeking into A selects session 0 (both by transcript timeline and scrubber virtual offset)
  assert.deepEqual(
    timeline.timelineMsToPlaybackPosition(15_000, loaded.meta.timelineSegments),
    { sessionIndex: 0, sessionOffsetMs: 15_000, virtualAudioMs: 15_000 },
  );
  assert.deepEqual(
    timeline.virtualAudioMsToSessionPosition(15_000, loaded.meta.timelineSegments),
    { sessionIndex: 0, sessionOffsetMs: 15_000, virtualAudioMs: 15_000 },
  );

  // Seeking into B selects session 1 with local offset 15s
  assert.deepEqual(
    timeline.timelineMsToPlaybackPosition(75_000, loaded.meta.timelineSegments),
    { sessionIndex: 1, sessionOffsetMs: 15_000, virtualAudioMs: 75_000 },
  );
  assert.deepEqual(
    timeline.virtualAudioMsToSessionPosition(75_000, loaded.meta.timelineSegments),
    { sessionIndex: 1, sessionOffsetMs: 15_000, virtualAudioMs: 75_000 },
  );

  // Streaming duration update path: A initially saved with 0ms, finalized to 50s before B is appended
  const resStreamA = await store.saveMediaBlob({
    classroomId: "cls-stream",
    blob: new Blob(["stream-A"], { type: "audio/webm" }),
    source: "import",
    fileName: "stream-a.webm",
    mimeType: "audio/webm",
    durationMs: 0,
    timelineStartMs: 0,
    append: false,
  });
  assert.equal(resStreamA.ok, true);
  await store.updateSessionDuration("cls-stream", resStreamA.sessionIndex, 50_000);

  const resStreamB = await store.saveMediaBlob({
    classroomId: "cls-stream",
    blob: new Blob(["stream-B"], { type: "audio/mpeg" }),
    source: "import",
    fileName: "stream-b.mp3",
    mimeType: "audio/mpeg",
    durationMs: 30_000,
    timelineStartMs: 50_000,
    append: true,
  });
  assert.equal(resStreamB.ok, true);

  const streamLoaded = await store.getClassroomAudio("cls-stream");
  assert.ok(streamLoaded);
  assert.equal(streamLoaded.meta.timelineSegments[0].durationMs, 50_000);
  assert.equal(streamLoaded.meta.timelineSegments[1].audioStartMs, 50_000);
  assert.deepEqual(
    timeline.virtualAudioMsToSessionPosition(20_000, streamLoaded.meta.timelineSegments),
    { sessionIndex: 0, sessionOffsetMs: 20_000, virtualAudioMs: 20_000 },
  );
  assert.deepEqual(
    timeline.virtualAudioMsToSessionPosition(65_000, streamLoaded.meta.timelineSegments),
    { sessionIndex: 1, sessionOffsetMs: 15_000, virtualAudioMs: 65_000 },
  );
});

test("buildAudioDownloadItems exports mixed-container sessions separately without concatenating bytes", async () => {
  const { audioStore, timeline } = await loadAudioModules();
  const store = audioStore.createMemoryAudioStore();

  // Session 0: live WebM recording
  await store.appendLiveChunk({
    classroomId: "cls-mixed",
    sessionIndex: 0,
    blob: new Blob(["WEBM-HEADER-AND-FRAMES"], { type: "audio/webm;codecs=opus" }),
    mimeType: "audio/webm;codecs=opus",
    timelineStartMs: 0,
    timelineEndMs: 20_000,
    audioStartMs: 0,
    durationMs: 20_000,
  });
  // Session 1: appended MP3 import
  await store.saveMediaBlob({
    classroomId: "cls-mixed",
    blob: new Blob(["ID3-MP3-AUDIO-FRAMES"], { type: "audio/mpeg" }),
    source: "import",
    fileName: "guest-segment.mp3",
    mimeType: "audio/mpeg",
    durationMs: 30_000,
    timelineStartMs: 20_000,
    append: true,
  });

  const loaded = await store.getClassroomAudio("cls-mixed");
  assert.ok(loaded);
  const items = timeline.buildAudioDownloadItems(loaded, "CS229: Linear Models");
  assert.equal(items.length, 2);
  assert.equal(items[0].filename, "CS229- Linear Models-part-1.webm");
  assert.equal(items[0].mimeType, "audio/webm;codecs=opus");
  assert.equal(await items[0].blob.text(), "WEBM-HEADER-AND-FRAMES");
  assert.equal(items[1].filename, "CS229- Linear Models-part-2.mp3");
  assert.equal(items[1].mimeType, "audio/mpeg");
  assert.equal(await items[1].blob.text(), "ID3-MP3-AUDIO-FRAMES");

  // Single-session classroom exports one file without -part-1 suffix
  await store.saveMediaBlob({
    classroomId: "cls-single",
    blob: new Blob(["SINGLE-M4A"], { type: "audio/mp4" }),
    source: "import",
    fileName: "talk.m4a",
    mimeType: "audio/mp4",
    durationMs: 10_000,
  });
  const singleLoaded = await store.getClassroomAudio("cls-single");
  assert.ok(singleLoaded);
  const singleItems = timeline.buildAudioDownloadItems(singleLoaded, "Lecture 1");
  assert.equal(singleItems.length, 1);
  assert.equal(singleItems[0].filename, "Lecture 1.m4a");
  assert.equal(await singleItems[0].blob.text(), "SINGLE-M4A");
});

test("connection preferences default retainLocalAudio to false and persist explicit opt-in", async () => {
  const zodUrl = import.meta.resolve("zod");
  const translationConfigUrl = asModule(
    (await compileTs("../lib/translation-config.ts")).replace(
      'from "zod"',
      `from ${JSON.stringify(zodUrl)}`,
    ),
  );
  const prefsUrl = asModule(
    (await compileTs("../lib/connection-preferences.ts")).replace(
      'from "./translation-config"',
      `from ${JSON.stringify(translationConfigUrl)}`,
    ),
  );
  const { readConnectionSettings, saveConnectionSettings } = await import(prefsUrl);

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
    retainLocalAudio: false,
  };
  const map = new Map();
  const storage = {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => map.set(k, v),
    removeItem: (k) => map.delete(k),
  };

  assert.equal(readConnectionSettings(storage, defaults).retainLocalAudio, false);
  saveConnectionSettings(storage, { ...defaults, retainLocalAudio: true });
  assert.equal(readConnectionSettings(storage, defaults).retainLocalAudio, true);
});

test("attachLocalFile and handleLoadedMetadata persist durationMs so seeking in attached A before appended B selects A", async () => {
  const { audioStore, timeline } = await loadAudioModules();
  const memoryStore = audioStore.createMemoryAudioStore();

  // Minimal React hook harness to run useRecordAudioPlayer directly
  const stateValues = [];
  const refs = [];
  const effects = [];
  let stateCursor = 0;
  let refCursor = 0;
  let effectCursor = 0;

  const reactHarnessUrl = asModule(`
    const hooks = globalThis.__audioPlayerHookHarness;
    export function useState(init) { return hooks.useState(init); }
    export function useRef(init) { return hooks.useRef(init); }
    export function useMemo(fn) { return fn(); }
    export function useCallback(fn) { return fn; }
    export function useEffect(fn) { hooks.useEffect(fn); }
  `);

  globalThis.__audioPlayerHookHarness = {
    useState(init) {
      const idx = stateCursor++;
      if (!(idx in stateValues)) {
        stateValues[idx] = typeof init === "function" ? init() : init;
      }
      const setState = (next) => {
        stateValues[idx] =
          typeof next === "function" ? next(stateValues[idx]) : next;
      };
      return [stateValues[idx], setState];
    },
    useRef(init) {
      const idx = refCursor++;
      if (!(idx in refs)) {
        refs[idx] = { current: init };
      }
      return refs[idx];
    },
    useEffect(fn) {
      const idx = effectCursor++;
      effects[idx] = fn;
    },
  };

  globalThis.__audioPlayerMemoryStore = memoryStore;
  globalThis.__audioStoreApplySessionDurationUpdate =
    audioStore.applySessionDurationUpdate;
  globalThis.__audioStoreMaxBytes = audioStore.MAX_AUDIO_STORE_BYTES;

  const audioStoreProxyUrl = asModule(`
    export const MAX_AUDIO_STORE_BYTES = globalThis.__audioStoreMaxBytes;
    export const applySessionDurationUpdate = globalThis.__audioStoreApplySessionDurationUpdate;
    export function getClassroomAudioStore() {
      return globalThis.__audioPlayerMemoryStore;
    }
  `);
  const timelineUrl = asModule(await compileTs("../lib/audio-timeline.ts"));
  const hookCode = (await compileTs("../hooks/use-record-audio-player.ts"))
    .replace('from "react"', `from ${JSON.stringify(reactHarnessUrl)}`)
    .replace('from "@/lib/audio-store"', `from ${JSON.stringify(audioStoreProxyUrl)}`)
    .replace('from "@/lib/audio-timeline"', `from ${JSON.stringify(timelineUrl)}`);
  const { useRecordAudioPlayer } = await import(asModule(hookCode));

  const origDocument = globalThis.document;
  const origWindow = globalThis.window;
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;

  let nextProbeDuration = 30;
  let urlSeq = 0;
  URL.createObjectURL = () => `blob:test-audio-${++urlSeq}`;
  URL.revokeObjectURL = () => {};
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.document = {
    createElement(tag) {
      assert.equal(tag, "audio");
      const listeners = new Map();
      const el = {
        preload: "",
        duration: nextProbeDuration,
        addEventListener(type, fn) {
          listeners.set(type, fn);
        },
        removeEventListener(type) {
          listeners.delete(type);
        },
        removeAttribute() {},
        load() {},
        set src(_v) {
          queueMicrotask(() => {
            if (Number.isFinite(el.duration) && el.duration > 0) {
              listeners.get("loadedmetadata")?.();
            } else {
              listeners.get("error")?.();
            }
          });
        },
      };
      return el;
    },
  };

  try {
    const audioEl = {
      currentTime: 0,
      duration: 30,
      playbackRate: 1,
      paused: true,
      readyState: 2,
      play: async () => {},
      pause: () => {},
    };
    const useRenderPlayer = (classroomId) => {
      stateCursor = 0;
      refCursor = 0;
      effectCursor = 0;
      return useRecordAudioPlayer({
        audioRef: { current: audioEl },
        classroomId,
        classroomTitle: "Attached Multi-Session",
        segments: [],
      });
    };

    // Case 1: attachLocalFile measures 30s duration before saving A, then B is appended at 30s.
    nextProbeDuration = 30;
    let player = useRenderPlayer("cls-attach-a");
    const fileA = new File(["attached-A-bytes"], "part-a.mp3", {
      type: "audio/mpeg",
    });
    await player.attachLocalFile(fileA);

    const metaAfterAttach = await memoryStore.getAudioMetadata("cls-attach-a");
    assert.ok(metaAfterAttach);
    assert.equal(metaAfterAttach.timelineSegments[0].durationMs, 30_000);
    assert.equal(metaAfterAttach.timelineSegments[0].timelineEndMs, 30_000);

    // Append session B starting at 30s (duration 40s)
    const appendB = await memoryStore.saveMediaBlob({
      classroomId: "cls-attach-a",
      blob: new Blob(["appended-B-bytes"], { type: "audio/mpeg" }),
      source: "import",
      fileName: "part-b.mp3",
      mimeType: "audio/mpeg",
      durationMs: 40_000,
      timelineStartMs: 30_000,
      append: true,
    });
    assert.equal(appendB.ok, true);

    const loaded1 = await memoryStore.getClassroomAudio("cls-attach-a");
    assert.ok(loaded1);
    assert.equal(loaded1.meta.timelineSegments[1].audioStartMs, 30_000);
    // Seeking to 10s in A must select session 0 (offset 10s), NOT session B
    assert.deepEqual(
      timeline.timelineMsToPlaybackPosition(10_000, loaded1.meta.timelineSegments),
      { sessionIndex: 0, sessionOffsetMs: 10_000, virtualAudioMs: 10_000 },
    );
    assert.deepEqual(
      timeline.timelineMsToPlaybackPosition(45_000, loaded1.meta.timelineSegments),
      { sessionIndex: 1, sessionOffsetMs: 15_000, virtualAudioMs: 45_000 },
    );

    // Case 2: Existing session A saved with durationMs: 0 (e.g. streaming import), B appended at 30s,
    // then handleLoadedMetadata measures A's 30s duration and persists it into timelineSegments
    // (shifting B's audioStartMs to 30s).
    await memoryStore.saveMediaBlob({
      classroomId: "cls-attach-zero",
      blob: fileA,
      source: "import",
      fileName: "part-a.mp3",
      mimeType: "audio/mpeg",
      durationMs: 0,
      timelineStartMs: 0,
      append: false,
    });

    const metaZero = await memoryStore.getAudioMetadata("cls-attach-zero");
    assert.ok(metaZero);
    assert.equal(metaZero.timelineSegments[0].durationMs, 0);

    // Append B starting at 30s while A still has durationMs: 0
    await memoryStore.saveMediaBlob({
      classroomId: "cls-attach-zero",
      blob: new Blob(["appended-B-bytes"], { type: "audio/mpeg" }),
      source: "import",
      fileName: "part-b.mp3",
      mimeType: "audio/mpeg",
      durationMs: 40_000,
      timelineStartMs: 30_000,
      append: true,
    });

    // Reload hook from store and fire handleLoadedMetadata with duration = 30s for session 0
    stateValues.length = 0;
    refs.length = 0;
    effects.length = 0;
    player = useRenderPlayer("cls-attach-zero");
    effects[0]();
    await new Promise((r) => setTimeout(r, 10));
    player = useRenderPlayer("cls-attach-zero");
    audioEl.duration = 30;
    player.audioHandlers.onLoadedMetadata();
    await new Promise((r) => setTimeout(r, 10));

    const loaded2 = await memoryStore.getClassroomAudio("cls-attach-zero");
    assert.ok(loaded2);
    assert.equal(loaded2.meta.timelineSegments[0].durationMs, 30_000);
    assert.equal(loaded2.meta.timelineSegments[0].timelineEndMs, 30_000);
    assert.equal(loaded2.meta.timelineSegments[1].audioStartMs, 30_000);
    assert.deepEqual(
      timeline.timelineMsToPlaybackPosition(10_000, loaded2.meta.timelineSegments),
      { sessionIndex: 0, sessionOffsetMs: 10_000, virtualAudioMs: 10_000 },
    );
    assert.deepEqual(
      timeline.virtualAudioMsToSessionPosition(10_000, loaded2.meta.timelineSegments),
      { sessionIndex: 0, sessionOffsetMs: 10_000, virtualAudioMs: 10_000 },
    );
    assert.deepEqual(
      timeline.timelineMsToPlaybackPosition(40_000, loaded2.meta.timelineSegments),
      { sessionIndex: 1, sessionOffsetMs: 10_000, virtualAudioMs: 40_000 },
    );
  } finally {
    delete globalThis.__audioPlayerHookHarness;
    delete globalThis.__audioPlayerMemoryStore;
    delete globalThis.__audioStoreApplySessionDurationUpdate;
    delete globalThis.__audioStoreMaxBytes;
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
    globalThis.document = origDocument;
    globalThis.window = origWindow;
  }
});

test("audio-timeline uses half-open intervals at touching boundaries and audio-store clamps appended timelineStartMs to retained session end", async () => {
  const { audioStore, timeline } = await loadAudioModules();

  const touchingSegments = [
    {
      sessionIndex: 0,
      timelineStartMs: 0,
      timelineEndMs: 30_000,
      audioStartMs: 0,
      durationMs: 30_000,
      mimeType: "audio/mpeg",
      startChunkIndex: 0,
      endChunkIndex: 0,
    },
    {
      sessionIndex: 1,
      timelineStartMs: 30_000,
      timelineEndMs: 50_000,
      audioStartMs: 30_000,
      durationMs: 20_000,
      mimeType: "audio/mpeg",
      startChunkIndex: 1,
      endChunkIndex: 1,
    },
  ];

  assert.equal(timeline.retainedAudioTimelineEndMs(touchingSegments), 50_000);
  assert.deepEqual(
    timeline.timelineMsToPlaybackPosition(29_999, touchingSegments),
    { sessionIndex: 0, sessionOffsetMs: 29_999, virtualAudioMs: 29_999 },
  );
  // Shared boundary 30_000 selects session 1 at offset 0 (half-open [0, 30_000))
  assert.deepEqual(
    timeline.timelineMsToPlaybackPosition(30_000, touchingSegments),
    { sessionIndex: 1, sessionOffsetMs: 0, virtualAudioMs: 30_000 },
  );
  // Final segment remains closed at its end
  assert.deepEqual(
    timeline.timelineMsToPlaybackPosition(50_000, touchingSegments),
    { sessionIndex: 1, sessionOffsetMs: 20_000, virtualAudioMs: 50_000 },
  );
  // Virtual scrubber at 30_000 also selects session 1 at offset 0
  assert.deepEqual(
    timeline.virtualAudioMsToSessionPosition(30_000, touchingSegments),
    { sessionIndex: 1, sessionOffsetMs: 0, virtualAudioMs: 30_000 },
  );

  // Within a single session with a pause gap, audio boundary 30_000 maps to the resumed segment's timelineStartMs
  const pausedSameSession = [
    {
      sessionIndex: 0,
      timelineStartMs: 0,
      timelineEndMs: 30_000,
      audioStartMs: 0,
      durationMs: 30_000,
      mimeType: "audio/webm",
      startChunkIndex: 0,
      endChunkIndex: 5,
    },
    {
      sessionIndex: 0,
      timelineStartMs: 50_000,
      timelineEndMs: 70_000,
      audioStartMs: 30_000,
      durationMs: 20_000,
      mimeType: "audio/webm",
      startChunkIndex: 6,
      endChunkIndex: 9,
    },
  ];
  assert.equal(
    timeline.playbackPositionToTimelineMs(0, 30_000, pausedSameSession),
    50_000,
  );

  // saveMediaBlob({ append: true }) enforces retained session end as lower bound for timelineStartMs
  const store = audioStore.createMemoryAudioStore();
  await store.saveMediaBlob({
    classroomId: "cls-clamp",
    blob: new Blob(["A"], { type: "audio/mpeg" }),
    source: "import",
    fileName: "a.mp3",
    mimeType: "audio/mpeg",
    durationMs: 30_000,
    timelineStartMs: 0,
  });
  await store.saveMediaBlob({
    classroomId: "cls-clamp",
    blob: new Blob(["B"], { type: "audio/mpeg" }),
    source: "import",
    fileName: "b.mp3",
    mimeType: "audio/mpeg",
    durationMs: 20_000,
    timelineStartMs: 18_000,
    append: true,
  });
  const loaded = await store.getClassroomAudio("cls-clamp");
  assert.ok(loaded);
  assert.equal(loaded.meta.timelineSegments[1].timelineStartMs, 30_000);
  assert.equal(loaded.meta.timelineSegments[1].timelineEndMs, 50_000);
});

test("LiveAudioRecorder preserves pre-timeslice audio across same-recorder pause/resume without a second attachStream", async () => {
  const { audioStore, recorder, timeline } = await loadAudioModules();

  const instances = [];
  class StopOnlyMediaRecorder {
    static isTypeSupported(mime) {
      return mime === "audio/webm;codecs=opus";
    }
    constructor(stream, options) {
      this.stream = stream;
      this.options = options;
      this.mimeType = options?.mimeType || "audio/webm;codecs=opus";
      this.state = "inactive";
      this.ondataavailable = null;
      this.onstop = null;
      this.onerror = null;
      this.pauseCalls = 0;
      this.resumeCalls = 0;
      instances.push(this);
    }
    start() {
      this.state = "recording";
    }
    pause() {
      this.pauseCalls += 1;
      this.state = "paused";
    }
    resume() {
      this.resumeCalls += 1;
      this.state = "recording";
    }
    stop() {
      this.state = "inactive";
      this.ondataavailable?.({
        data: new Blob(["single-session-stop-chunk"], { type: this.mimeType }),
      });
      this.onstop?.();
    }
  }

  // Case 1: Continuous classroom timeline (mute/stall at 2s before 5s timeslice,
  // stall for 3s, resume at classroom offset 2000ms, record another 3s, stop).
  const store1 = audioStore.createMemoryAudioStore();
  let wallMs = 1_000;
  const live1 = new recorder.LiveAudioRecorder({
    classroomId: "cls-same-recorder-continuous",
    store: store1,
    recorderCtor: StopOnlyMediaRecorder,
    timesliceMs: 5_000,
    now: () => wallMs,
  });

  await live1.attachStream({ id: "mic-1" }, 0);
  assert.equal(instances.length, 1);

  wallMs = 3_000; // 2s recorded before first timeslice
  live1.pause(2_000);
  assert.equal(instances[0].pauseCalls, 1);
  assert.equal(instances[0].state, "paused");

  wallMs = 6_000; // 3s stall
  live1.resume(2_000);
  assert.equal(instances[0].resumeCalls, 1);
  assert.equal(instances[0].state, "recording");

  wallMs = 9_000; // 3s more recorded (5s total active audio)
  await live1.stop();
  assert.equal(instances.length, 1);

  const loaded1 = await store1.getClassroomAudio("cls-same-recorder-continuous");
  assert.ok(loaded1);
  assert.equal(loaded1.sessions.length, 1);
  assert.equal(loaded1.meta.durationMs, 5_000);
  assert.equal(loaded1.meta.timelineSegments.length, 1);
  assert.equal(loaded1.meta.timelineSegments[0].timelineStartMs, 0);
  assert.equal(loaded1.meta.timelineSegments[0].timelineEndMs, 5_000);
  assert.equal(loaded1.meta.timelineSegments[0].audioStartMs, 0);
  assert.equal(loaded1.meta.timelineSegments[0].durationMs, 5_000);

  // Clicking 1s and 4s transcript entries maps to audio 1s and 4s (not 0s and 2s)
  assert.deepEqual(
    timeline.timelineMsToPlaybackPosition(1_000, loaded1.meta.timelineSegments),
    { sessionIndex: 0, sessionOffsetMs: 1_000, virtualAudioMs: 1_000 },
  );
  assert.deepEqual(
    timeline.timelineMsToPlaybackPosition(4_000, loaded1.meta.timelineSegments),
    { sessionIndex: 0, sessionOffsetMs: 4_000, virtualAudioMs: 4_000 },
  );
  assert.equal(
    timeline.playbackPositionToTimelineMs(0, 1_000, loaded1.meta.timelineSegments),
    1_000,
  );
  assert.equal(
    timeline.playbackPositionToTimelineMs(0, 4_000, loaded1.meta.timelineSegments),
    4_000,
  );

  // Case 2: Discontinuous classroom timeline on same MediaRecorder before first timeslice
  // (record 2s, pause at 2s, stall 3s, resume at classroom offset 5000ms, record 3s, stop).
  const store2 = audioStore.createMemoryAudioStore();
  wallMs = 10_000;
  const live2 = new recorder.LiveAudioRecorder({
    classroomId: "cls-same-recorder-gap",
    store: store2,
    recorderCtor: StopOnlyMediaRecorder,
    timesliceMs: 5_000,
    now: () => wallMs,
  });

  await live2.attachStream({ id: "mic-2" }, 0);
  assert.equal(instances.length, 2);

  wallMs = 12_000; // 2s recorded
  live2.pause(2_000);
  wallMs = 15_000; // 3s stall, timeline jumps to 5s
  live2.resume(5_000);
  wallMs = 18_000; // 3s more recorded
  await live2.stop();
  assert.equal(instances.length, 2);

  const loaded2 = await store2.getClassroomAudio("cls-same-recorder-gap");
  assert.ok(loaded2);
  assert.equal(loaded2.sessions.length, 1);
  assert.equal(loaded2.meta.durationMs, 5_000);
  assert.equal(loaded2.meta.timelineSegments.length, 2);
  assert.deepEqual(
    {
      timelineStartMs: loaded2.meta.timelineSegments[0].timelineStartMs,
      timelineEndMs: loaded2.meta.timelineSegments[0].timelineEndMs,
      audioStartMs: loaded2.meta.timelineSegments[0].audioStartMs,
      durationMs: loaded2.meta.timelineSegments[0].durationMs,
    },
    {
      timelineStartMs: 0,
      timelineEndMs: 2_000,
      audioStartMs: 0,
      durationMs: 2_000,
    },
  );
  assert.deepEqual(
    {
      timelineStartMs: loaded2.meta.timelineSegments[1].timelineStartMs,
      timelineEndMs: loaded2.meta.timelineSegments[1].timelineEndMs,
      audioStartMs: loaded2.meta.timelineSegments[1].audioStartMs,
      durationMs: loaded2.meta.timelineSegments[1].durationMs,
    },
    {
      timelineStartMs: 5_000,
      timelineEndMs: 8_000,
      audioStartMs: 2_000,
      durationMs: 3_000,
    },
  );
  assert.deepEqual(
    timeline.timelineMsToPlaybackPosition(1_000, loaded2.meta.timelineSegments),
    { sessionIndex: 0, sessionOffsetMs: 1_000, virtualAudioMs: 1_000 },
  );
  assert.deepEqual(
    timeline.timelineMsToPlaybackPosition(6_000, loaded2.meta.timelineSegments),
    { sessionIndex: 0, sessionOffsetMs: 3_000, virtualAudioMs: 3_000 },
  );
});

test("archive BilingualTranscriptRow separates timestamp seek from text edit and preserves active drafts on seek", async () => {
  const React = require("react");
  const { renderToStaticMarkup } = require("react-dom/server");

  const reactUrl = asModule(`
    import { createRequire } from "node:module";
    const React = createRequire(${JSON.stringify(import.meta.url)})("react");
    export default React;
    export const { Fragment, useState, useRef, useMemo, useCallback, useEffect, useLayoutEffect, memo } = React;
  `);
  const lucideUrl = asModule(`
    import { createRequire } from "node:module";
    const React = createRequire(${JSON.stringify(import.meta.url)})("react");
    function icon(name) {
      return (props) => React.createElement("svg", { "data-icon": name, ...props });
    }
    export const AlertTriangle = icon("alert-triangle");
    export const Languages = icon("languages");
    export const Loader2 = icon("loader-2");
    export const Play = icon("play");
    export const Pause = icon("pause");
    export const RefreshCw = icon("refresh-cw");
    export const RotateCcw = icon("rotate-ccw");
    export const RotateCw = icon("rotate-cw");
    export const Download = icon("download");
    export const Trash2 = icon("trash-2");
    export const Upload = icon("upload");
    export const VolumeX = icon("volume-x");
    export const X = icon("x");
  `);
  const typesUrl = asModule(await compileTs("../lib/classroom-types.ts"));
  const summaryMarkdownStubUrl = asModule(
    `export function collectSummaryMarkdownTextRuns() { return []; }`,
  );
  const searchUrl = asModule(
    await compileTs("../lib/transcript-search.ts", [
      ['from "@/lib/classroom-types"', `from ${JSON.stringify(typesUrl)}`],
      [
        'from "@/lib/summary-markdown"',
        `from ${JSON.stringify(summaryMarkdownStubUrl)}`,
      ],
    ]),
  );
  const mediaImportStubUrl = asModule(
    `export const MEDIA_FILE_ACCEPT = "audio/*,video/*";`,
  );
  const rowUrl = asModule(
    await compileTs(
      "../components/bilingual-transcript-row.tsx",
      [
        ['from "react"', `from ${JSON.stringify(reactUrl)}`],
        ['from "lucide-react"', `from ${JSON.stringify(lucideUrl)}`],
        ['from "@/lib/classroom-types"', `from ${JSON.stringify(typesUrl)}`],
        ['from "@/lib/transcript-search"', `from ${JSON.stringify(searchUrl)}`],
      ],
      true,
    ),
  );
  const playerUrl = asModule(
    await compileTs(
      "../components/record-audio-player.tsx",
      [
        ['from "react"', `from ${JSON.stringify(reactUrl)}`],
        ['from "lucide-react"', `from ${JSON.stringify(lucideUrl)}`],
        ['from "@/lib/classroom-types"', `from ${JSON.stringify(typesUrl)}`],
        ['from "@/lib/media-import"', `from ${JSON.stringify(mediaImportStubUrl)}`],
      ],
      true,
    ),
  );

  const [{ BilingualTranscriptRow }, { RecordAudioPlayer }] = await Promise.all([
    import(rowUrl),
    import(playerUrl),
  ]);

  const segment = {
    id: "seg-combo-1",
    offset_ms: 15_000,
    english: "Gradient decent converges.",
    chinese: "梯度下降收敛。",
  };

  // 1. Non-editing archive row: timestamp click seeks, text click edits
  const sought = [];
  const startedEdits = [];
  const idleTree = BilingualTranscriptRow({
    segment,
    showTranslation: true,
    variant: "archive",
    hasAudio: true,
    isAudioActive: false,
    isAudioPlaying: false,
    onTimestampClick: (seg) => sought.push(seg.offset_ms),
    editable: true,
    onStartEdit: (seg, field) => startedEdits.push({ id: seg.id, field }),
  });

  const [timestampBtn, textContainer] = idleTree.props.children;
  assert.equal(timestampBtn.type, "button");
  assert.equal(timestampBtn.props["data-segment-edit-control"], "true");

  // MouseDown on timestamp button prevents focus loss from an active editor
  let prevented = false;
  timestampBtn.props.onMouseDown({
    button: 0,
    preventDefault() {
      prevented = true;
    },
  });
  assert.equal(prevented, true);

  // Clicking timestamp seeks without entering edit mode
  timestampBtn.props.onClick();
  assert.deepEqual(sought, [15_000]);
  assert.deepEqual(startedEdits, []);

  // Clicking English or Chinese text enters edit mode without seeking
  const [englishNode, chineseNode] = textContainer.props.children;
  englishNode.props.onClick({
    currentTarget: null,
    clientX: 0,
    clientY: 0,
  });
  chineseNode.props.onClick({
    currentTarget: null,
    clientX: 0,
    clientY: 0,
  });
  assert.deepEqual(startedEdits, [
    { id: "seg-combo-1", field: "english" },
    { id: "seg-combo-1", field: "chinese" },
  ]);
  assert.deepEqual(sought, [15_000]);

  // 2. Active edit draft + audio active renders both classes and preserves draft while seeking
  let committed = 0;
  let cancelled = 0;
  const activeEdit = {
    segmentId: segment.id,
    field: "english",
    draft: "Gradient descent converges cleanly.",
    initialCaretOffset: 16,
    originalEnglish: segment.english,
    originalChinese: segment.chinese,
    saving: false,
    error: null,
    pendingCommit: null,
  };
  const editingHtml = renderToStaticMarkup(
    React.createElement(BilingualTranscriptRow, {
      segment,
      showTranslation: true,
      variant: "archive",
      hasAudio: true,
      isAudioActive: true,
      isAudioPlaying: true,
      onTimestampClick: (seg) => sought.push(seg.offset_ms),
      editable: true,
      activeEdit,
      onDraftChange: () => {},
      onCommitEdit: () => {
        committed += 1;
      },
      onCancelEdit: () => {
        cancelled += 1;
      },
    }),
  );
  assert.match(editingHtml, /class="record-transcript is-audio-active is-editing"/);
  assert.match(editingHtml, /data-segment-edit-control="true"/);
  assert.match(editingHtml, /Gradient descent converges cleanly\./);
  assert.equal(committed, 0);
  assert.equal(cancelled, 0);

  // 3. RecordAudioPlayer marks itself as a segment-edit control so player interactions do not blur-discard drafts
  const playerHtml = renderToStaticMarkup(
    React.createElement(RecordAudioPlayer, {
      playing: true,
      currentTimeMs: 15_000,
      durationMs: 60_000,
      playbackRate: 1,
      onTogglePlay: () => {},
      onSeekMs: () => {},
      onSkipSeconds: () => {},
      onCycleSpeed: () => {},
      onDownload: () => {},
      onDelete: () => {},
    }),
  );
  assert.match(
    playerHtml,
    /<footer[^>]*class="record-audio-player"[^>]*data-segment-edit-control="true"/,
  );
});

test("measureMediaBlobDurationMs and attachLocalFile reject corrupt, timed-out, and zero-duration files before persistence", async () => {
  const { audioStore } = await loadAudioModules();
  const memoryStore = audioStore.createMemoryAudioStore();
  let saveCalls = 0;
  const wrappedStore = {
    ...memoryStore,
    async saveMediaBlob(input) {
      saveCalls += 1;
      return memoryStore.saveMediaBlob(input);
    },
  };

  const stateValues = [];
  const refs = [];
  const effects = [];
  let stateCursor = 0;
  let refCursor = 0;
  let effectCursor = 0;

  const reactHarnessUrl = asModule(`
    const hooks = globalThis.__audioProbeHookHarness;
    export function useState(init) { return hooks.useState(init); }
    export function useRef(init) { return hooks.useRef(init); }
    export function useMemo(fn) { return fn(); }
    export function useCallback(fn) { return fn; }
    export function useEffect(fn) { hooks.useEffect(fn); }
  `);

  globalThis.__audioProbeHookHarness = {
    useState(init) {
      const idx = stateCursor++;
      if (!(idx in stateValues)) {
        stateValues[idx] = typeof init === "function" ? init() : init;
      }
      const setState = (next) => {
        stateValues[idx] =
          typeof next === "function" ? next(stateValues[idx]) : next;
      };
      return [stateValues[idx], setState];
    },
    useRef(init) {
      const idx = refCursor++;
      if (!(idx in refs)) {
        refs[idx] = { current: init };
      }
      return refs[idx];
    },
    useEffect(fn) {
      const idx = effectCursor++;
      effects[idx] = fn;
    },
  };

  globalThis.__audioProbeStore = wrappedStore;
  globalThis.__audioProbeApplyDuration = audioStore.applySessionDurationUpdate;
  globalThis.__audioProbeMaxBytes = audioStore.MAX_AUDIO_STORE_BYTES;

  const audioStoreProxyUrl = asModule(`
    export const MAX_AUDIO_STORE_BYTES = globalThis.__audioProbeMaxBytes;
    export const applySessionDurationUpdate = globalThis.__audioProbeApplyDuration;
    export function getClassroomAudioStore() {
      return globalThis.__audioProbeStore;
    }
  `);
  const timelineUrl = asModule(await compileTs("../lib/audio-timeline.ts"));
  const hookCode = (await compileTs("../hooks/use-record-audio-player.ts"))
    .replace('from "react"', `from ${JSON.stringify(reactHarnessUrl)}`)
    .replace('from "@/lib/audio-store"', `from ${JSON.stringify(audioStoreProxyUrl)}`)
    .replace('from "@/lib/audio-timeline"', `from ${JSON.stringify(timelineUrl)}`);
  const { measureMediaBlobDurationMs, useRecordAudioPlayer } = await import(
    asModule(hookCode)
  );

  const origDocument = globalThis.document;
  const origWindow = globalThis.window;
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;

  let probeMode = "ok";
  let urlSeq = 0;
  URL.createObjectURL = () => `blob:probe-${++urlSeq}`;
  URL.revokeObjectURL = () => {};
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.document = {
    createElement(tag) {
      assert.equal(tag, "audio");
      const listeners = new Map();
      const el = {
        preload: "",
        duration: probeMode === "ok" ? 12.5 : 0,
        error: probeMode === "decode_error" ? { code: 3 } : null,
        addEventListener(type, fn) {
          listeners.set(type, fn);
        },
        removeEventListener(type) {
          listeners.delete(type);
        },
        removeAttribute() {},
        load() {},
        set src(_v) {
          if (probeMode === "timeout") {
            return;
          }
          queueMicrotask(() => {
            if (probeMode === "decode_error") {
              listeners.get("error")?.();
            } else {
              listeners.get("loadedmetadata")?.();
            }
          });
        },
      };
      return el;
    },
  };

  try {
    // 1. Direct probe results
    probeMode = "ok";
    assert.deepEqual(
      await measureMediaBlobDurationMs(new Blob(["valid"], { type: "audio/mpeg" })),
      { status: "ok", durationMs: 12_500 },
    );

    probeMode = "decode_error";
    assert.deepEqual(
      await measureMediaBlobDurationMs(new Blob(["corrupt"], { type: "audio/mpeg" })),
      { status: "decode_error", mediaErrorCode: 3 },
    );

    probeMode = "zero_duration";
    assert.deepEqual(
      await measureMediaBlobDurationMs(new Blob(["zero"], { type: "audio/mpeg" })),
      { status: "zero_duration", durationMs: 0 },
    );

    // Empty blob returns zero_duration immediately
    assert.deepEqual(
      await measureMediaBlobDurationMs(new Blob([], { type: "audio/mpeg" })),
      { status: "zero_duration", durationMs: 0 },
    );

    probeMode = "timeout";
    assert.deepEqual(
      await measureMediaBlobDurationMs(new Blob(["slow"], { type: "audio/mpeg" }), 25),
      { status: "timeout" },
    );

    // 2. attachLocalFile blocks saveMediaBlob on decode_error and zero_duration
    const useRenderPlayer = () => {
      stateCursor = 0;
      refCursor = 0;
      effectCursor = 0;
      return useRecordAudioPlayer({
        audioRef: { current: null },
        classroomId: "cls-probe-reject",
        segments: [],
      });
    };

    probeMode = "decode_error";
    let player = useRenderPlayer();
    await player.attachLocalFile(
      new File(["not-real-audio"], "broken.mp3", { type: "audio/mpeg" }),
    );
    player = useRenderPlayer();
    assert.equal(saveCalls, 0);
    assert.equal(player.hasAudio, false);
    assert.match(player.warning ?? "", /无法解析所选音频文件/);

    probeMode = "zero_duration";
    await player.attachLocalFile(
      new File(["empty-frames"], "zero.mp3", { type: "audio/mpeg" }),
    );
    player = useRenderPlayer();
    assert.equal(saveCalls, 0);
    assert.equal(player.hasAudio, false);
    assert.match(player.warning ?? "", /时长为 0/);
    assert.equal(await memoryStore.getClassroomAudio("cls-probe-reject"), null);
  } finally {
    delete globalThis.__audioProbeHookHarness;
    delete globalThis.__audioProbeStore;
    delete globalThis.__audioProbeApplyDuration;
    delete globalThis.__audioProbeMaxBytes;
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
    globalThis.document = origDocument;
    globalThis.window = origWindow;
  }
});

test("useRecordAudioPlayer classifies play() rejections, ignores AbortError, and maps <audio> onError events", async () => {
  const { audioStore } = await loadAudioModules();
  const memoryStore = audioStore.createMemoryAudioStore();
  await memoryStore.saveMediaBlob({
    classroomId: "cls-err",
    blob: new Blob(["audio-bytes"], { type: "audio/mpeg" }),
    source: "import",
    fileName: "lecture.mp3",
    mimeType: "audio/mpeg",
    durationMs: 60_000,
  });

  const stateValues = [];
  const refs = [];
  const effects = [];
  let stateCursor = 0;
  let refCursor = 0;
  let effectCursor = 0;

  const reactHarnessUrl = asModule(`
    const hooks = globalThis.__audioErrHookHarness;
    export function useState(init) { return hooks.useState(init); }
    export function useRef(init) { return hooks.useRef(init); }
    export function useMemo(fn) { return fn(); }
    export function useCallback(fn) { return fn; }
    export function useEffect(fn) { hooks.useEffect(fn); }
  `);

  globalThis.__audioErrHookHarness = {
    useState(init) {
      const idx = stateCursor++;
      if (!(idx in stateValues)) {
        stateValues[idx] = typeof init === "function" ? init() : init;
      }
      const setState = (next) => {
        stateValues[idx] =
          typeof next === "function" ? next(stateValues[idx]) : next;
      };
      return [stateValues[idx], setState];
    },
    useRef(init) {
      const idx = refCursor++;
      if (!(idx in refs)) {
        refs[idx] = { current: init };
      }
      return refs[idx];
    },
    useEffect(fn) {
      const idx = effectCursor++;
      effects[idx] = fn;
    },
  };

  globalThis.__audioErrStore = memoryStore;
  globalThis.__audioErrApplyDuration = audioStore.applySessionDurationUpdate;
  globalThis.__audioErrMaxBytes = audioStore.MAX_AUDIO_STORE_BYTES;

  const audioStoreProxyUrl = asModule(`
    export const MAX_AUDIO_STORE_BYTES = globalThis.__audioErrMaxBytes;
    export const applySessionDurationUpdate = globalThis.__audioErrApplyDuration;
    export function getClassroomAudioStore() {
      return globalThis.__audioErrStore;
    }
  `);
  const timelineUrl = asModule(await compileTs("../lib/audio-timeline.ts"));
  const hookCode = (await compileTs("../hooks/use-record-audio-player.ts"))
    .replace('from "react"', `from ${JSON.stringify(reactHarnessUrl)}`)
    .replace('from "@/lib/audio-store"', `from ${JSON.stringify(audioStoreProxyUrl)}`)
    .replace('from "@/lib/audio-timeline"', `from ${JSON.stringify(timelineUrl)}`);
  const { useRecordAudioPlayer } = await import(asModule(hookCode));

  const origWindow = globalThis.window;
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;

  URL.createObjectURL = () => "blob:cls-err-0";
  URL.revokeObjectURL = () => {};
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
  };

  try {
    let nextPlayError = null;
    let playCallCount = 0;
    const audioEl = {
      currentTime: 0,
      duration: 60,
      playbackRate: 1,
      paused: true,
      readyState: 2,
      error: null,
      play() {
        playCallCount += 1;
        if (nextPlayError) {
          return Promise.reject(nextPlayError);
        }
        return Promise.resolve();
      },
      pause() {
        this.paused = true;
      },
    };

    const useRenderPlayer = () => {
      stateCursor = 0;
      refCursor = 0;
      effectCursor = 0;
      return useRecordAudioPlayer({
        audioRef: { current: audioEl },
        classroomId: "cls-err",
        segments: [],
      });
    };

    // Initial load effect
    let player = useRenderPlayer();
    effects[0]();
    await new Promise((r) => setTimeout(r, 10));
    player = useRenderPlayer();
    // Sync durationMsRef effect
    effects[1]?.();
    assert.equal(player.hasAudio, true);
    assert.equal(player.durationMs, 60_000);

    // 1. AbortError during seek/play is ignored without surfacing a warning
    const abortErr = new Error("The play() request was interrupted.");
    abortErr.name = "AbortError";
    nextPlayError = abortErr;
    player.seekToAudioMs(10_000, { autoPlay: true });
    await new Promise((r) => setTimeout(r, 10));
    player = useRenderPlayer();
    assert.equal(player.warning, null);
    assert.equal(player.playbackError, null);

    // 2. NotAllowedError surfaces retryable autoplay block and retryPlay clears it
    const notAllowed = new Error("Autoplay blocked");
    notAllowed.name = "NotAllowedError";
    nextPlayError = notAllowed;
    player.togglePlay();
    await new Promise((r) => setTimeout(r, 10));
    player = useRenderPlayer();
    assert.equal(player.playbackError?.kind, "autoplay_blocked");
    assert.equal(player.playbackError?.recovery, "retry");
    assert.equal(player.playbackError?.fatal, false);
    assert.match(player.warning ?? "", /自动播放/);

    nextPlayError = null;
    player.retryPlay();
    await new Promise((r) => setTimeout(r, 10));
    player = useRenderPlayer();
    assert.equal(player.playbackError, null);
    assert.equal(player.warning, null);

    // 3. NotSupportedError surfaces fatal unsupported_source and blocks further togglePlay
    const notSupported = new Error("Unsupported format");
    notSupported.name = "NotSupportedError";
    nextPlayError = notSupported;
    player.togglePlay();
    await new Promise((r) => setTimeout(r, 10));
    player = useRenderPlayer();
    assert.equal(player.playbackError?.kind, "unsupported_source");
    assert.equal(player.playbackError?.recovery, "replace_or_delete");
    assert.equal(player.playbackError?.fatal, true);
    assert.match(player.warning ?? "", /不支持该音频格式/);

    const callsBeforeBlockedToggle = playCallCount;
    player.togglePlay();
    assert.equal(playCallCount, callsBeforeBlockedToggle);

    // 4. <audio> onError stops playing state and maps MediaError codes
    player.audioHandlers.onPlay();
    player = useRenderPlayer();
    assert.equal(player.playing, true);
    audioEl.error = { code: 3 }; // MEDIA_ERR_DECODE
    player.audioHandlers.onError();
    player = useRenderPlayer();
    assert.equal(player.playing, false);
    assert.equal(player.playbackError?.kind, "decode_error");
    assert.equal(player.playbackError?.recovery, "replace_or_delete");
    assert.equal(player.playbackError?.fatal, true);
    assert.match(player.warning ?? "", /解码失败/);

    audioEl.error = { code: 2 }; // MEDIA_ERR_NETWORK
    player.audioHandlers.onError();
    player = useRenderPlayer();
    assert.equal(player.playbackError?.kind, "network_error");
    assert.equal(player.playbackError?.recovery, "retry");
    assert.equal(player.playbackError?.fatal, false);
  } finally {
    delete globalThis.__audioErrHookHarness;
    delete globalThis.__audioErrStore;
    delete globalThis.__audioErrApplyDuration;
    delete globalThis.__audioErrMaxBytes;
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
    globalThis.window = origWindow;
  }
});

test("RecordAudioPlayer disables controls on zero duration or fatal error, renders inline recovery actions, and holds deleting state until onDelete settles", async () => {
  const React = require("react");
  const { renderToStaticMarkup } = require("react-dom/server");

  const reactUrl = asModule(`
    import { createRequire } from "node:module";
    const React = createRequire(${JSON.stringify(import.meta.url)})("react");
    export default React;
    export const { Fragment, useState, useRef, useMemo, useCallback, useEffect, useLayoutEffect, memo } = React;
  `);
  const lucideUrl = asModule(`
    import { createRequire } from "node:module";
    const React = createRequire(${JSON.stringify(import.meta.url)})("react");
    function icon(name) {
      return (props) => React.createElement("svg", { "data-icon": name, ...props });
    }
    export const AlertTriangle = icon("alert-triangle");
    export const Play = icon("play");
    export const Pause = icon("pause");
    export const RotateCcw = icon("rotate-ccw");
    export const RotateCw = icon("rotate-cw");
    export const Download = icon("download");
    export const Trash2 = icon("trash-2");
    export const Upload = icon("upload");
    export const VolumeX = icon("volume-x");
    export const X = icon("x");
  `);
  const typesUrl = asModule(await compileTs("../lib/classroom-types.ts"));
  const mediaImportStubUrl = asModule(
    `export const MEDIA_FILE_ACCEPT = "audio/*,video/*";`,
  );

  const playerUrl = asModule(
    await compileTs(
      "../components/record-audio-player.tsx",
      [
        ['from "react"', `from ${JSON.stringify(reactUrl)}`],
        ['from "lucide-react"', `from ${JSON.stringify(lucideUrl)}`],
        ['from "@/lib/classroom-types"', `from ${JSON.stringify(typesUrl)}`],
        ['from "@/lib/media-import"', `from ${JSON.stringify(mediaImportStubUrl)}`],
      ],
      true,
    ),
  );
  const { RecordAudioPlayer } = await import(playerUrl);

  // 1. Zero duration disables Play, Skip, and progress slider
  const zeroHtml = renderToStaticMarkup(
    React.createElement(RecordAudioPlayer, {
      playing: false,
      currentTimeMs: 0,
      durationMs: 0,
      playbackRate: 1,
      onTogglePlay() {},
      onSeekMs() {},
      onSkipSeconds() {},
      onCycleSpeed() {},
      onDownload() {},
      onDelete: async () => {},
    }),
  );
  assert.match(zeroHtml, /class="record-audio-play-btn"[^>]*disabled=""/);
  assert.match(zeroHtml, /aria-label="后退 5 秒"[^>]*disabled=""/);
  assert.match(zeroHtml, /aria-label="前进 5 秒"[^>]*disabled=""/);
  assert.match(zeroHtml, /class="record-audio-slider"[^>]*disabled=""/);

  // 2. Retryable autoplay error shows inline Retry button and keeps controls enabled
  const autoplayHtml = renderToStaticMarkup(
    React.createElement(RecordAudioPlayer, {
      playing: false,
      currentTimeMs: 10_000,
      durationMs: 60_000,
      playbackRate: 1,
      warning: "浏览器阻止了自动播放，请点击“重试播放”继续收听。",
      playbackError: {
        kind: "autoplay_blocked",
        message: "浏览器阻止了自动播放，请点击“重试播放”继续收听。",
        recovery: "retry",
        fatal: false,
      },
      onDismissWarning() {},
      onTogglePlay() {},
      onRetryPlay() {},
      onSeekMs() {},
      onSkipSeconds() {},
      onCycleSpeed() {},
      onDownload() {},
      onDelete: async () => {},
    }),
  );
  assert.match(autoplayHtml, /重试播放/);
  assert.doesNotMatch(autoplayHtml, /class="record-audio-play-btn"[^>]*disabled=""/);

  // 3. Fatal decode error disables Play/Skip/Slider and shows Replace + Delete inline actions
  const fatalHtml = renderToStaticMarkup(
    React.createElement(RecordAudioPlayer, {
      playing: false,
      currentTimeMs: 10_000,
      durationMs: 60_000,
      playbackRate: 1,
      warning: "本地音频解码失败，文件可能已损坏，请更换音频或删除本地录音。",
      playbackError: {
        kind: "decode_error",
        message: "本地音频解码失败，文件可能已损坏，请更换音频或删除本地录音。",
        recovery: "replace_or_delete",
        fatal: true,
      },
      onDismissWarning() {},
      onTogglePlay() {},
      onSeekMs() {},
      onSkipSeconds() {},
      onCycleSpeed() {},
      onDownload() {},
      onDelete: async () => {},
      onReplaceFile: async () => {},
    }),
  );
  assert.match(fatalHtml, /更换音频/);
  assert.match(fatalHtml, /删除录音/);
  assert.match(fatalHtml, /class="record-audio-play-btn"[^>]*disabled=""/);
  assert.match(fatalHtml, /aria-label="后退 5 秒"[^>]*disabled=""/);
  assert.match(fatalHtml, /aria-label="前进 5 秒"[^>]*disabled=""/);

  // 4. Delete confirmation awaits onDelete() before collapsing confirmDelete, keeping 删除中… visible
  const stateValues = [];
  const refs = [];
  let stateCursor = 0;
  let refCursor = 0;

  const statefulReactUrl = asModule(`
    import { createRequire } from "node:module";
    const React = createRequire(${JSON.stringify(import.meta.url)})("react");
    const hooks = globalThis.__recordAudioPlayerDeleteHarness;
    export default React;
    export function useState(init) { return hooks.useState(init); }
    export function useRef(init) { return hooks.useRef(init); }
  `);

  globalThis.__recordAudioPlayerDeleteHarness = {
    useState(init) {
      const idx = stateCursor++;
      if (!(idx in stateValues)) {
        stateValues[idx] = typeof init === "function" ? init() : init;
      }
      const setState = (next) => {
        stateValues[idx] =
          typeof next === "function" ? next(stateValues[idx]) : next;
      };
      return [stateValues[idx], setState];
    },
    useRef(init) {
      const idx = refCursor++;
      if (!(idx in refs)) {
        refs[idx] = { current: init };
      }
      return refs[idx];
    },
  };

  try {
    const statefulPlayerUrl = asModule(
      await compileTs(
        "../components/record-audio-player.tsx",
        [
          ['from "react"', `from ${JSON.stringify(statefulReactUrl)}`],
          ['from "lucide-react"', `from ${JSON.stringify(lucideUrl)}`],
          ['from "@/lib/classroom-types"', `from ${JSON.stringify(typesUrl)}`],
          ['from "@/lib/media-import"', `from ${JSON.stringify(mediaImportStubUrl)}`],
        ],
        true,
      ),
    );
    const { RecordAudioPlayer: StatefulPlayer } = await import(statefulPlayerUrl);

    let resolveDelete;
    const onDelete = () =>
      new Promise((resolve) => {
        resolveDelete = resolve;
      });

    const renderTree = () => {
      stateCursor = 0;
      refCursor = 0;
      return StatefulPlayer({
        playing: false,
        currentTimeMs: 0,
        durationMs: 30_000,
        playbackRate: 1,
        deleting: false,
        onTogglePlay() {},
        onSeekMs() {},
        onSkipSeconds() {},
        onCycleSpeed() {},
        onDownload() {},
        onDelete,
      });
    };

    const findNode = (node, pred) => {
      if (!node || typeof node !== "object") return null;
      if (pred(node)) return node;
      const children = node.props?.children;
      if (Array.isArray(children)) {
        for (const child of children) {
          const found = findNode(child, pred);
          if (found) return found;
        }
      } else if (children) {
        return findNode(children, pred);
      }
      return null;
    };

    // Click trash button to open confirmation group
    let tree = renderTree();
    const trashBtn = findNode(
      tree,
      (n) => n.type === "button" && n.props?.["aria-label"] === "删除本地录音",
    );
    assert.ok(trashBtn);
    trashBtn.props.onClick();

    // Confirm group is now open with "确认删除"
    tree = renderTree();
    let confirmBtn = findNode(
      tree,
      (n) => n.type === "button" && n.props?.className === "record-audio-confirm-btn",
    );
    assert.ok(confirmBtn);
    assert.equal(confirmBtn.props.children, "确认删除");

    // Click confirm delete: while onDelete is pending, confirm group stays open and shows "删除中…"
    confirmBtn.props.onClick();
    tree = renderTree();
    confirmBtn = findNode(
      tree,
      (n) => n.type === "button" && n.props?.className === "record-audio-confirm-btn",
    );
    assert.ok(confirmBtn, "confirm group must stay mounted while onDelete is pending");
    assert.equal(confirmBtn.props.children, "删除中…");
    assert.equal(confirmBtn.props.disabled, true);

    // Resolve onDelete: confirm group collapses back to trash button
    resolveDelete();
    await new Promise((r) => setTimeout(r, 10));
    tree = renderTree();
    assert.equal(
      findNode(
        tree,
        (n) => n.type === "button" && n.props?.className === "record-audio-confirm-btn",
      ),
      null,
    );
    assert.ok(
      findNode(
        tree,
        (n) => n.type === "button" && n.props?.["aria-label"] === "删除本地录音",
      ),
    );
  } finally {
    delete globalThis.__recordAudioPlayerDeleteHarness;
  }
});

test("ConnectionSettings retention helper copy uses plain Chinese without internal storage jargon", async () => {
  const src = await readFile(
    new URL("../components/connection-settings.tsx", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(src, /Opus/);
  assert.doesNotMatch(src, /IndexedDB（lectureflow-audio-store）/);
  assert.doesNotMatch(src, /lectureflow-audio-store/);
  assert.match(src, /当前浏览器本地存储/);
});

test("measureMediaBlobDurationMs resolves stream-style WebM Infinity duration via bounded fallback and attachLocalFile preserves previous recording on empty/corrupt replacement", async () => {
  const { audioStore } = await loadAudioModules();
  const memoryStore = audioStore.createMemoryAudioStore();

  const stateValues = [];
  const refs = [];
  const effects = [];
  let stateCursor = 0;
  let refCursor = 0;
  let effectCursor = 0;

  const reactHarnessUrl = asModule(`
    const hooks = globalThis.__audioWebmFallbackHarness;
    export function useState(init) { return hooks.useState(init); }
    export function useRef(init) { return hooks.useRef(init); }
    export function useMemo(fn) { return fn(); }
    export function useCallback(fn) { return fn; }
    export function useEffect(fn) { hooks.useEffect(fn); }
  `);

  globalThis.__audioWebmFallbackHarness = {
    useState(init) {
      const idx = stateCursor++;
      if (!(idx in stateValues)) {
        stateValues[idx] = typeof init === "function" ? init() : init;
      }
      const setState = (next) => {
        stateValues[idx] =
          typeof next === "function" ? next(stateValues[idx]) : next;
      };
      return [stateValues[idx], setState];
    },
    useRef(init) {
      const idx = refCursor++;
      if (!(idx in refs)) {
        refs[idx] = { current: init };
      }
      return refs[idx];
    },
    useEffect(fn) {
      const idx = effectCursor++;
      effects[idx] = fn;
    },
  };

  globalThis.__audioWebmFallbackStore = memoryStore;
  globalThis.__audioWebmFallbackApplyDuration =
    audioStore.applySessionDurationUpdate;
  globalThis.__audioWebmFallbackMaxBytes = audioStore.MAX_AUDIO_STORE_BYTES;

  const audioStoreProxyUrl = asModule(`
    export const MAX_AUDIO_STORE_BYTES = globalThis.__audioWebmFallbackMaxBytes;
    export const applySessionDurationUpdate = globalThis.__audioWebmFallbackApplyDuration;
    export function getClassroomAudioStore() {
      return globalThis.__audioWebmFallbackStore;
    }
  `);
  const timelineUrl = asModule(await compileTs("../lib/audio-timeline.ts"));
  const hookCode = (await compileTs("../hooks/use-record-audio-player.ts"))
    .replace('from "react"', `from ${JSON.stringify(reactHarnessUrl)}`)
    .replace('from "@/lib/audio-store"', `from ${JSON.stringify(audioStoreProxyUrl)}`)
    .replace('from "@/lib/audio-timeline"', `from ${JSON.stringify(timelineUrl)}`);
  const { measureMediaBlobDurationMs, useRecordAudioPlayer } = await import(
    asModule(hookCode)
  );

  const origDocument = globalThis.document;
  const origWindow = globalThis.window;
  const origAudioContext = globalThis.AudioContext;
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;

  let scenario = "infinity_seek_durationchange";
  let decodeCalls = 0;
  let audioCtxClosed = 0;
  let nextDecodedResult = { duration: 0.8, length: 38400 };
  let nextDecodeError = null;
  let urlSeq = 0;

  URL.createObjectURL = () => `blob:webm-fallback-${++urlSeq}`;
  URL.revokeObjectURL = () => {};
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.AudioContext = class FakeAudioContext {
    async decodeAudioData() {
      decodeCalls += 1;
      if (nextDecodeError) {
        throw nextDecodeError;
      }
      return nextDecodedResult;
    }
    async close() {
      audioCtxClosed += 1;
    }
  };
  globalThis.document = {
    createElement(tag) {
      assert.equal(tag, "audio");
      const listeners = new Map();
      let currentTimeValue = 0;
      const el = {
        preload: "",
        duration: Number.POSITIVE_INFINITY,
        error: null,
        buffered: { length: 0, end: () => 0 },
        get currentTime() {
          return currentTimeValue;
        },
        set currentTime(val) {
          currentTimeValue = val;
          queueMicrotask(() => {
            if (scenario === "infinity_seek_durationchange") {
              el.duration = 0.8;
              currentTimeValue = 0.8;
              listeners.get("durationchange")?.();
            } else if (scenario === "infinity_seek_currenttime") {
              // Edge-like stream WebM: duration stays Infinity, currentTime clamps to 0.248 s
              currentTimeValue = 0.248;
              listeners.get("timeupdate")?.();
              listeners.get("seeked")?.();
            } else if (scenario === "infinity_seek_zero") {
              // Genuinely empty container: seek resolves duration = 0
              el.duration = 0;
              currentTimeValue = 0;
              listeners.get("durationchange")?.();
            } else if (
              scenario === "infinity_decode_fallback" ||
              scenario === "infinity_decode_empty" ||
              scenario === "infinity_decode_corrupt" ||
              scenario === "infinity_oversized_unknown"
            ) {
              // Seek settles at 0 without resolving finite duration -> triggers bounded decodeAudioData fallback
              currentTimeValue = 0;
              listeners.get("seeked")?.();
            }
          });
        },
        addEventListener(type, fn) {
          listeners.set(type, fn);
        },
        removeEventListener(type) {
          listeners.delete(type);
        },
        removeAttribute() {},
        load() {},
        set src(_v) {
          queueMicrotask(() => {
            if (scenario === "corrupt_error") {
              el.error = { code: 4 };
              listeners.get("error")?.();
            } else {
              listeners.get("loadedmetadata")?.();
            }
          });
        },
      };
      return el;
    },
  };

  try {
    const webmBlob = new Blob([new Uint8Array(2945)], {
      type: "audio/webm;codecs=opus",
    });

    // 1. Infinity metadata resolved via seek-to-end durationchange
    scenario = "infinity_seek_durationchange";
    assert.deepEqual(await measureMediaBlobDurationMs(webmBlob), {
      status: "ok",
      durationMs: 800,
    });
    assert.equal(decodeCalls, 0);

    // 2. Infinity metadata where duration remains Infinity on seeked, but currentTime clamps to 0.248 s
    scenario = "infinity_seek_currenttime";
    assert.deepEqual(await measureMediaBlobDurationMs(webmBlob), {
      status: "ok",
      durationMs: 248,
    });
    assert.equal(decodeCalls, 0);

    // 3. Infinity metadata where seek cannot resolve duration -> bounded decodeAudioData fallback succeeds
    scenario = "infinity_decode_fallback";
    nextDecodeError = null;
    nextDecodedResult = { duration: 0.78, length: 37440 };
    assert.deepEqual(await measureMediaBlobDurationMs(webmBlob), {
      status: "ok",
      durationMs: 780,
    });
    assert.equal(decodeCalls, 1);
    assert.equal(audioCtxClosed, 1);

    // 4. Genuinely empty stream-style WebM resolved to finite 0 on seek -> zero_duration
    scenario = "infinity_seek_zero";
    assert.deepEqual(await measureMediaBlobDurationMs(webmBlob), {
      status: "zero_duration",
      durationMs: 0,
    });

    // 5. Genuinely empty stream-style WebM decoded with 0 frames -> zero_duration
    scenario = "infinity_decode_empty";
    nextDecodeError = null;
    nextDecodedResult = { duration: 0, length: 0 };
    assert.deepEqual(await measureMediaBlobDurationMs(webmBlob), {
      status: "zero_duration",
      durationMs: 0,
    });

    // 6. Corrupt stream-style WebM where decodeAudioData fails -> decode_error
    scenario = "infinity_decode_corrupt";
    nextDecodeError = new Error("Unable to decode audio data");
    assert.deepEqual(await measureMediaBlobDurationMs(webmBlob), {
      status: "decode_error",
    });

    // 7. Oversized (> 16 MB) unresolved Infinity blob skips decodeAudioData and returns unknown_duration (distinct from zero_duration)
    scenario = "infinity_oversized_unknown";
    const callsBeforeOversized = decodeCalls;
    const oversizedPseudoBlob = {
      size: 17 * 1024 * 1024,
      type: "audio/webm;codecs=opus",
      async arrayBuffer() {
        throw new Error("should not read oversized blob into memory");
      },
    };
    assert.deepEqual(
      await measureMediaBlobDurationMs(oversizedPseudoBlob, 100),
      { status: "unknown_duration" },
    );
    assert.equal(decodeCalls, callsBeforeOversized);

    // 8. Re-linking a stream-style MediaRecorder WebM via attachLocalFile succeeds,
    //    and subsequent empty or corrupt replacements preserve the previous recording.
    const useRenderPlayer = () => {
      stateCursor = 0;
      refCursor = 0;
      effectCursor = 0;
      return useRecordAudioPlayer({
        audioRef: { current: null },
        classroomId: "cls-webm-relink",
        segments: [],
      });
    };

    scenario = "infinity_seek_durationchange";
    let player = useRenderPlayer();
    const firstWebm = new File([new Uint8Array(2945)], "lecture-recording.webm", {
      type: "audio/webm;codecs=opus",
    });
    await player.attachLocalFile(firstWebm);
    player = useRenderPlayer();
    assert.equal(player.hasAudio, true);
    assert.equal(player.durationMs, 800);
    assert.equal(player.warning, null);
    const savedBeforeBadReplace = await memoryStore.getClassroomAudio(
      "cls-webm-relink",
    );
    assert.ok(savedBeforeBadReplace);
    assert.equal(savedBeforeBadReplace.meta.fileName, "lecture-recording.webm");
    assert.equal(savedBeforeBadReplace.meta.durationMs, 800);

    // Attempt replacement with a genuinely empty file -> rejected, previous recording preserved
    const emptyReplacement = new File([], "empty.webm", {
      type: "audio/webm;codecs=opus",
    });
    await player.attachLocalFile(emptyReplacement);
    player = useRenderPlayer();
    assert.equal(player.hasAudio, true);
    assert.equal(player.durationMs, 800);
    assert.match(player.warning ?? "", /时长为 0/);
    const afterEmptyReplace = await memoryStore.getClassroomAudio(
      "cls-webm-relink",
    );
    assert.equal(afterEmptyReplace?.meta.fileName, "lecture-recording.webm");
    assert.equal(afterEmptyReplace?.meta.durationMs, 800);

    // Attempt replacement with a corrupt file -> rejected, previous recording preserved
    scenario = "corrupt_error";
    const corruptReplacement = new File(["corrupt-bytes"], "corrupt.webm", {
      type: "audio/webm;codecs=opus",
    });
    await player.attachLocalFile(corruptReplacement);
    player = useRenderPlayer();
    assert.equal(player.hasAudio, true);
    assert.equal(player.durationMs, 800);
    assert.match(player.warning ?? "", /无法解析所选音频文件/);
    const afterCorruptReplace = await memoryStore.getClassroomAudio(
      "cls-webm-relink",
    );
    assert.equal(afterCorruptReplace?.meta.fileName, "lecture-recording.webm");
    assert.equal(afterCorruptReplace?.meta.durationMs, 800);

    // Valid replacement with Edge-like Infinity/currentTime=0.248 WebM succeeds and updates store
    scenario = "infinity_seek_currenttime";
    const secondWebm = new File([new Uint8Array(2945)], "edge-export.webm", {
      type: "audio/webm;codecs=opus",
    });
    await player.attachLocalFile(secondWebm);
    player = useRenderPlayer();
    assert.equal(player.hasAudio, true);
    assert.equal(player.durationMs, 248);
    assert.equal(player.warning, null);
    const afterValidReplace = await memoryStore.getClassroomAudio(
      "cls-webm-relink",
    );
    assert.equal(afterValidReplace?.meta.fileName, "edge-export.webm");
    assert.equal(afterValidReplace?.meta.durationMs, 248);
  } finally {
    delete globalThis.__audioWebmFallbackHarness;
    delete globalThis.__audioWebmFallbackStore;
    delete globalThis.__audioWebmFallbackApplyDuration;
    delete globalThis.__audioWebmFallbackMaxBytes;
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
    globalThis.document = origDocument;
    globalThis.window = origWindow;
    globalThis.AudioContext = origAudioContext;
  }
});