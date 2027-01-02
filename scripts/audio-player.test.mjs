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

let cachedMediaDemuxerUrl = null;
async function getMediaDemuxerUrl() {
  if (!cachedMediaDemuxerUrl) {
    cachedMediaDemuxerUrl = asModule(await compileTs("../lib/media-demuxer.ts"));
  }
  return cachedMediaDemuxerUrl;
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
    export const { Fragment, useState, useRef, useMemo, useCallback, useEffect, useLayoutEffect, useSyncExternalStore, memo } = React;
  `);
  const lucideUrl = asModule(`
    import { createRequire } from "node:module";
    const React = createRequire(${JSON.stringify(import.meta.url)})("react");
    function icon(name) {
      return (props) => React.createElement("svg", { "data-icon": name, ...props });
    }
    export const AlertCircle = icon("alert-circle");
    export const AlertTriangle = icon("alert-triangle");
    export const Bookmark = icon("bookmark");
    export const Languages = icon("languages");
    export const Loader2 = icon("loader-2");
    export const Pencil = icon("pencil");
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
  const segmentEditStubUrl = asModule(
    `export function hasActiveTextSelection() { return false; }
export function computeCaretOffsetFromClick(_container, _x, _y, fallbackLength) { return fallbackLength; }`,
  );
  const popoverStubUrl = asModule(
    `export function Popover({ children }) { return children; }
export function PopoverTrigger({ children }) { return children; }
export function PopoverContent() { return null; }
export function PopoverAnchor({ children }) { return children; }`,
  );
  const rowUrl = asModule(
    await compileTs(
      "../components/bilingual-transcript-row.tsx",
      [
        ['from "react"', `from ${JSON.stringify(reactUrl)}`],
        ['from "lucide-react"', `from ${JSON.stringify(lucideUrl)}`],
        ['from "@/components/ui/popover"', `from ${JSON.stringify(popoverStubUrl)}`],
        ['from "@/lib/classroom-types"', `from ${JSON.stringify(typesUrl)}`],
        ['from "@/lib/transcript-search"', `from ${JSON.stringify(searchUrl)}`],
        ['from "@/lib/segment-edit"', `from ${JSON.stringify(segmentEditStubUrl)}`],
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
    await assert.rejects(
      () => store.deleteClassroomAudio("cls-denied-idb"),
      (err) => err?.name === "SecurityError",
    );
    assert.equal(warnings.length, 0);
  } finally {
    if (originalDesc) {
      Object.defineProperty(globalThis, "indexedDB", originalDesc);
    } else {
      delete globalThis.indexedDB;
    }
  }
});

function createFakeAudioIndexedDB() {
  const metaMap = new Map();
  const chunksMap = new Map();
  const handles = [];
  let openCount = 0;
  let blockNextOpen = false;
  let closeAfterOpenCount = 0;

  function makeInvalidStateError() {
    const err = new Error(
      "Failed to execute 'transaction' on 'IDBDatabase': The database connection is closing.",
    );
    err.name = "InvalidStateError";
    return err;
  }

  function createHandle() {
    const storeNames = new Set();
    const db = {
      isClosed: false,
      closeCalls: 0,
      onclose: null,
      onversionchange: null,
      objectStoreNames: {
        contains: (name) => storeNames.has(name),
      },
      createObjectStore(name) {
        storeNames.add(name);
        return {
          createIndex() {},
        };
      },
      close() {
        db.closeCalls += 1;
        db.isClosed = true;
      },
      simulateAbnormalClose({ emitOnClose = true } = {}) {
        db.isClosed = true;
        if (emitOnClose) {
          db.onclose?.();
        }
      },
      simulateVersionChange() {
        db.onversionchange?.();
      },
      transaction() {
        if (db.isClosed) {
          throw makeInvalidStateError();
        }
        let aborted = false;
        let pendingRequests = 0;
        let completeScheduled = false;
        const scheduleComplete = () => {
          if (completeScheduled || aborted || pendingRequests > 0) return;
          completeScheduled = true;
          setTimeout(() => {
            completeScheduled = false;
            if (!aborted && pendingRequests === 0) {
              tx.oncomplete?.();
            }
          }, 0);
        };
        const makeTxRequest = (value) => {
          pendingRequests += 1;
          const req = { result: undefined, error: null, onsuccess: null, onerror: null };
          queueMicrotask(() => {
            req.result = value;
            req.onsuccess?.();
            pendingRequests -= 1;
            scheduleComplete();
          });
          return req;
        };
        const tx = {
          error: null,
          oncomplete: null,
          onerror: null,
          onabort: null,
          abort() {
            aborted = true;
            queueMicrotask(() => {
              tx.onabort?.();
            });
          },
          objectStore(name) {
            if (name === "metadata") {
              return {
                get: (key) => makeTxRequest(metaMap.get(key)),
                put: (val) => {
                  metaMap.set(val.classroomId, structuredClone(val));
                  return makeTxRequest(val.classroomId);
                },
                delete: (key) => {
                  metaMap.delete(key);
                  return makeTxRequest(undefined);
                },
              };
            }
            if (name === "chunks") {
              return {
                put: (val) => {
                  chunksMap.set(`${val.classroomId}:${val.chunkIndex}`, val);
                  return makeTxRequest([val.classroomId, val.chunkIndex]);
                },
                delete: (key) => {
                  chunksMap.delete(`${key[0]}:${key[1]}`);
                  return makeTxRequest(undefined);
                },
                index() {
                  return {
                    getAll: (classroomId) =>
                      makeTxRequest(
                        [...chunksMap.values()].filter(
                          (c) => c.classroomId === classroomId,
                        ),
                      ),
                    getAllKeys: (classroomId) =>
                      makeTxRequest(
                        [...chunksMap.values()]
                          .filter((c) => c.classroomId === classroomId)
                          .map((c) => [c.classroomId, c.chunkIndex]),
                      ),
                  };
                },
              };
            }
            throw new Error(`Unknown store: ${name}`);
          },
        };
        scheduleComplete();
        return tx;
      },
    };
    handles.push(db);
    return db;
  }

  const factory = {
    open() {
      openCount += 1;
      const req = {
        result: null,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };
      if (blockNextOpen) {
        blockNextOpen = false;
        queueMicrotask(() => {
          req.onblocked?.();
        });
        return req;
      }
      const db = createHandle();
      if (closeAfterOpenCount > 0) {
        closeAfterOpenCount -= 1;
        db.isClosed = true;
      }
      req.result = db;
      queueMicrotask(() => {
        req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };

  return {
    factory,
    handles,
    getOpenCount: () => openCount,
    setBlockNextOpen: (v) => {
      blockNextOpen = v;
    },
    setCloseAfterOpenCount: (n) => {
      closeAfterOpenCount = n;
    },
  };
}

test("createClassroomAudioStore recovers from db.onclose, db.onversionchange, request.onblocked, and closed-connection InvalidStateError", async () => {
  const { audioStore } = await loadAudioModules();

  // 1. db.onclose clears cached dbPromise and reopens cleanly
  const idb1 = createFakeAudioIndexedDB();
  const store1 = audioStore.createClassroomAudioStore({
    indexedDB: idb1.factory,
  });

  const write1 = await store1.appendLiveChunk({
    classroomId: "cls-recover",
    sessionIndex: 0,
    blob: new Blob(["part-1-"], { type: "audio/webm" }),
    mimeType: "audio/webm",
    timelineStartMs: 0,
    timelineEndMs: 5_000,
    audioStartMs: 0,
    durationMs: 5_000,
  });
  assert.equal(write1.ok, true);
  assert.equal(idb1.getOpenCount(), 1);

  idb1.handles[0].simulateAbnormalClose({ emitOnClose: true });

  const write2 = await store1.appendLiveChunk({
    classroomId: "cls-recover",
    sessionIndex: 0,
    blob: new Blob(["part-2"], { type: "audio/webm" }),
    mimeType: "audio/webm",
    timelineStartMs: 0,
    timelineEndMs: 10_000,
    audioStartMs: 0,
    durationMs: 10_000,
  });
  assert.equal(write2.ok, true);
  assert.equal(idb1.getOpenCount(), 2);

  // Stale onclose from handle[0] must NOT clear handle[1]
  idb1.handles[0].onclose?.();
  const loadedAfterStaleClose = await store1.getClassroomAudio("cls-recover");
  assert.ok(loadedAfterStaleClose);
  assert.equal(await loadedAfterStaleClose.sessions[0].blob.text(), "part-1-part-2");
  assert.equal(idb1.getOpenCount(), 2);

  // 2. db.onversionchange closes old handle, clears dbPromise, and reopens on next op
  idb1.handles[1].simulateVersionChange();
  assert.equal(idb1.handles[1].closeCalls, 1);
  assert.equal(idb1.handles[1].isClosed, true);

  const metaAfterVersionChange = await store1.getAudioMetadata("cls-recover");
  assert.ok(metaAfterVersionChange);
  assert.equal(metaAfterVersionChange.chunkCount, 2);
  assert.equal(idb1.getOpenCount(), 3);

  // Stale onversionchange from handle[0] must NOT invalidate handle[2]
  idb1.handles[0].simulateVersionChange();
  assert.ok(await store1.getAudioMetadata("cls-recover"));
  assert.equal(idb1.getOpenCount(), 3);

  // 3. InvalidStateError without onclose triggers a single reopen-and-retry across methods
  idb1.handles[2].simulateAbnormalClose({ emitOnClose: false });
  const write3 = await store1.appendLiveChunk({
    classroomId: "cls-recover",
    sessionIndex: 0,
    blob: new Blob(["-part-3"], { type: "audio/webm" }),
    mimeType: "audio/webm",
    timelineStartMs: 0,
    timelineEndMs: 15_000,
    audioStartMs: 0,
    durationMs: 15_000,
  });
  assert.equal(write3.ok, true);
  assert.equal(idb1.getOpenCount(), 4);

  // Retry on saveMediaBlob, updateSessionDuration, getClassroomAudio, and deleteClassroomAudio
  idb1.handles[3].simulateAbnormalClose({ emitOnClose: false });
  const savedMedia = await store1.saveMediaBlob({
    classroomId: "cls-media-retry",
    blob: new Blob(["mp3-retry"], { type: "audio/mpeg" }),
    source: "import",
    fileName: "retry.mp3",
    mimeType: "audio/mpeg",
    durationMs: 10_000,
  });
  assert.equal(savedMedia.ok, true);
  assert.equal(idb1.getOpenCount(), 5);

  idb1.handles[4].simulateAbnormalClose({ emitOnClose: false });
  await store1.updateSessionDuration("cls-media-retry", 0, 25_000);
  assert.equal(idb1.getOpenCount(), 6);
  const updatedMeta = await store1.getAudioMetadata("cls-media-retry");
  assert.equal(updatedMeta?.durationMs, 25_000);

  idb1.handles[5].simulateAbnormalClose({ emitOnClose: false });
  await store1.deleteClassroomAudio("cls-media-retry");
  assert.equal(idb1.getOpenCount(), 7);
  assert.equal(await store1.getAudioMetadata("cls-media-retry"), null);

  // Persistent InvalidStateError only retries once (does not loop infinitely)
  idb1.handles[6].simulateAbnormalClose({ emitOnClose: false });
  idb1.setCloseAfterOpenCount(1);
  const failedRetry = await store1.appendLiveChunk({
    classroomId: "cls-recover",
    sessionIndex: 0,
    blob: new Blob(["fail"], { type: "audio/webm" }),
    mimeType: "audio/webm",
    timelineStartMs: 0,
    timelineEndMs: 20_000,
    audioStartMs: 0,
    durationMs: 20_000,
  });
  assert.equal(failedRetry.ok, false);
  assert.equal(failedRetry.reason, "error");
  assert.equal(idb1.getOpenCount(), 8);

  // 4. request.onblocked rejects cleanly and clears dbPromise so subsequent ops recover
  const idbBlocked = createFakeAudioIndexedDB();
  idbBlocked.setBlockNextOpen(true);
  const storeBlocked = audioStore.createClassroomAudioStore({
    indexedDB: idbBlocked.factory,
  });

  const blockedRes = await storeBlocked.appendLiveChunk({
    classroomId: "cls-blocked",
    sessionIndex: 0,
    blob: new Blob(["blocked"], { type: "audio/webm" }),
    mimeType: "audio/webm",
    timelineStartMs: 0,
    timelineEndMs: 5_000,
    audioStartMs: 0,
    durationMs: 5_000,
  });
  assert.equal(blockedRes.ok, false);
  assert.equal(blockedRes.reason, "error");
  assert.equal(idbBlocked.getOpenCount(), 1);

  const unblockedRes = await storeBlocked.appendLiveChunk({
    classroomId: "cls-blocked",
    sessionIndex: 0,
    blob: new Blob(["unblocked"], { type: "audio/webm" }),
    mimeType: "audio/webm",
    timelineStartMs: 0,
    timelineEndMs: 5_000,
    audioStartMs: 0,
    durationMs: 5_000,
  });
  assert.equal(unblockedRes.ok, true);
  assert.equal(idbBlocked.getOpenCount(), 2);

  // 5. Explicit store.close() closes handle and prevents automatic reopening
  storeBlocked.close();
  await Promise.resolve();
  assert.equal(idbBlocked.handles[0].isClosed, true);
  const afterCloseRes = await storeBlocked.appendLiveChunk({
    classroomId: "cls-blocked",
    sessionIndex: 0,
    blob: new Blob(["after-close"], { type: "audio/webm" }),
    mimeType: "audio/webm",
    timelineStartMs: 0,
    timelineEndMs: 10_000,
    audioStartMs: 0,
    durationMs: 10_000,
  });
  assert.equal(afterCloseRes.ok, false);
  assert.equal(afterCloseRes.reason, "unsupported");
  assert.equal(await storeBlocked.getAudioMetadata("cls-blocked"), null);
  assert.equal(idbBlocked.getOpenCount(), 2);
});

test("LiveAudioRecorder retries failed chunks in order and stops without saving incomplete recordings on unrecoverable errors", async () => {
  const { audioStore, recorder } = await loadAudioModules();

  const instances = [];
  class FakeMediaRecorder {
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
      instances.push(this);
    }
    start() {
      this.state = "recording";
    }
    stop() {
      this.state = "inactive";
      this.onstop?.();
    }
    emitChunk(label) {
      this.ondataavailable?.({
        data: new Blob([label], { type: this.mimeType }),
      });
    }
  }

  // 1. "unsupported" immediately disables, warns once, and stops MediaRecorder
  const unsupportedWarnings = [];
  let unsupportedCalls = 0;
  const unsupportedStore = {
    async appendLiveChunk() {
      unsupportedCalls += 1;
      return {
        ok: false,
        reason: "unsupported",
        message: "当前浏览器环境不支持本地 IndexedDB 音频存储。",
      };
    },
    async saveMediaBlob() {
      return { ok: false, reason: "unsupported", message: "unsupported" };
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

  const liveUnsupported = new recorder.LiveAudioRecorder({
    classroomId: "cls-unsupported",
    store: unsupportedStore,
    recorderCtor: FakeMediaRecorder,
    retryDelayMs: 0,
    now: () => 1_000,
    onWarning: (msg) => unsupportedWarnings.push(msg),
  });
  await liveUnsupported.attachStream({ id: "mic-unsupported" }, 0);
  const recUnsupported = instances[instances.length - 1];
  assert.equal(recUnsupported.state, "recording");

  recUnsupported.emitChunk("c1");
  recUnsupported.emitChunk("c2");
  await liveUnsupported.stop();

  assert.equal(recUnsupported.state, "inactive");
  assert.equal(unsupportedCalls, 1);
  assert.equal(unsupportedWarnings.length, 1);
  assert.match(unsupportedWarnings[0], /不支持本地 IndexedDB/);

  // 2. First-chunk transient failure retries the same chunk in order and preserves all 4 chunks (including header)
  const recoveryBackingStore = audioStore.createMemoryAudioStore();
  let recoveryAttempts = 0;
  const attemptedRecoveryLabels = [];
  const recoveryStore = {
    ...recoveryBackingStore,
    async appendLiveChunk(input) {
      recoveryAttempts += 1;
      attemptedRecoveryLabels.push(await input.blob.text());
      if (recoveryAttempts === 1) {
        return {
          ok: false,
          reason: "error",
          message: "transient first-chunk error",
        };
      }
      return recoveryBackingStore.appendLiveChunk(input);
    },
  };

  const recoveryWarnings = [];
  let recoveryClock = 2_000;
  const liveRecovery = new recorder.LiveAudioRecorder({
    classroomId: "cls-first-chunk-recovery",
    store: recoveryStore,
    recorderCtor: FakeMediaRecorder,
    retryDelayMs: 5,
    now: () => {
      recoveryClock += 250;
      return recoveryClock;
    },
    onWarning: (msg) => recoveryWarnings.push(msg),
  });
  await liveRecovery.attachStream({ id: "mic-recovery" }, 0);
  const recRecovery = instances[instances.length - 1];

  // Emit all 4 chunks back-to-back while chunk 0 is failing & retrying
  recRecovery.emitChunk("WEBM-HEADER|");
  recRecovery.emitChunk("cluster-1|");
  recRecovery.emitChunk("cluster-2|");
  recRecovery.emitChunk("cluster-3");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(recRecovery.state, "recording");
  await liveRecovery.stop();

  assert.equal(recoveryWarnings.length, 0);
  assert.deepEqual(attemptedRecoveryLabels, [
    "WEBM-HEADER|",
    "WEBM-HEADER|",
    "cluster-1|",
    "cluster-2|",
    "cluster-3",
  ]);
  const recoveredAudio = await recoveryBackingStore.getClassroomAudio(
    "cls-first-chunk-recovery",
  );
  assert.ok(recoveredAudio);
  assert.equal(recoveredAudio.meta.chunkCount, 4);
  assert.equal(
    await recoveredAudio.sessions[0].blob.text(),
    "WEBM-HEADER|cluster-1|cluster-2|cluster-3",
  );

  // 3. Unrecoverable first-chunk failure stops after bounded retries, warns once, and leaves no headerless suffix in store
  const unrecoverableBackingStore = audioStore.createMemoryAudioStore();
  const attemptedUnrecoverableLabels = [];
  const unrecoverableStore = {
    ...unrecoverableBackingStore,
    async appendLiveChunk(input) {
      const text = await input.blob.text();
      attemptedUnrecoverableLabels.push(text);
      if (text === "WEBM-HEADER|") {
        return {
          ok: false,
          reason: "error",
          message: "本地音频保存失败，转写与笔记不受影响。",
        };
      }
      return unrecoverableBackingStore.appendLiveChunk(input);
    },
  };

  const unrecoverableWarnings = [];
  const liveUnrecoverable = new recorder.LiveAudioRecorder({
    classroomId: "cls-first-chunk-unrecoverable",
    store: unrecoverableStore,
    recorderCtor: FakeMediaRecorder,
    retryDelayMs: 5,
    now: () => 3_000,
    onWarning: (msg) => unrecoverableWarnings.push(msg),
  });
  await liveUnrecoverable.attachStream({ id: "mic-unrecoverable" }, 0);
  const recUnrecoverable = instances[instances.length - 1];

  // Even though chunks 1-3 would succeed if attempted, they must NOT be written after chunk 0 fails permanently
  recUnrecoverable.emitChunk("WEBM-HEADER|");
  recUnrecoverable.emitChunk("cluster-1|");
  recUnrecoverable.emitChunk("cluster-2|");
  recUnrecoverable.emitChunk("cluster-3");
  await liveUnrecoverable.stop();

  assert.equal(recUnrecoverable.state, "inactive");
  assert.deepEqual(attemptedUnrecoverableLabels, [
    "WEBM-HEADER|",
    "WEBM-HEADER|",
    "WEBM-HEADER|",
  ]);
  assert.equal(unrecoverableWarnings.length, 1);
  assert.match(unrecoverableWarnings[0], /本地音频保存失败/);
  assert.equal(
    await unrecoverableBackingStore.getAudioMetadata(
      "cls-first-chunk-unrecoverable",
    ),
    null,
  );
  assert.equal(
    await unrecoverableBackingStore.getClassroomAudio(
      "cls-first-chunk-unrecoverable",
    ),
    null,
  );

  // 4. Unrecoverable mid-session failure stops cleanly without appending post-gap chunks
  const midFailBackingStore = audioStore.createMemoryAudioStore();
  const attemptedMidFailLabels = [];
  const midFailStore = {
    ...midFailBackingStore,
    async appendLiveChunk(input) {
      const text = await input.blob.text();
      attemptedMidFailLabels.push(text);
      if (text === "cluster-1|") {
        return {
          ok: false,
          reason: "error",
          message: "本地音频保存失败，转写与笔记不受影响。",
        };
      }
      return midFailBackingStore.appendLiveChunk(input);
    },
  };

  const midFailWarnings = [];
  const liveMidFail = new recorder.LiveAudioRecorder({
    classroomId: "cls-mid-chunk-unrecoverable",
    store: midFailStore,
    recorderCtor: FakeMediaRecorder,
    retryDelayMs: 5,
    now: () => 4_000,
    onWarning: (msg) => midFailWarnings.push(msg),
  });
  await liveMidFail.attachStream({ id: "mic-mid-fail" }, 0);
  const recMidFail = instances[instances.length - 1];

  recMidFail.emitChunk("WEBM-HEADER|");
  recMidFail.emitChunk("cluster-1|");
  recMidFail.emitChunk("cluster-2");
  await liveMidFail.stop();

  assert.equal(recMidFail.state, "inactive");
  assert.deepEqual(attemptedMidFailLabels, [
    "WEBM-HEADER|",
    "cluster-1|",
    "cluster-1|",
    "cluster-1|",
  ]);
  assert.equal(midFailWarnings.length, 1);
  const midFailAudio = await midFailBackingStore.getClassroomAudio(
    "cls-mid-chunk-unrecoverable",
  );
  assert.ok(midFailAudio);
  assert.equal(midFailAudio.meta.chunkCount, 1);
  assert.equal(await midFailAudio.sessions[0].blob.text(), "WEBM-HEADER|");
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
  const mediaDemuxerUrl = await getMediaDemuxerUrl();
  const hookCode = (await compileTs("../hooks/use-record-audio-player.ts"))
    .replace('from "react"', `from ${JSON.stringify(reactHarnessUrl)}`)
    .replace('from "@/lib/audio-store"', `from ${JSON.stringify(audioStoreProxyUrl)}`)
    .replace('from "@/lib/audio-timeline"', `from ${JSON.stringify(timelineUrl)}`)
    .replace('from "@/lib/media-demuxer"', `from ${JSON.stringify(mediaDemuxerUrl)}`);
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
    export const { Fragment, useState, useRef, useMemo, useCallback, useEffect, useLayoutEffect, useSyncExternalStore, memo } = React;
  `);
  const lucideUrl = asModule(`
    import { createRequire } from "node:module";
    const React = createRequire(${JSON.stringify(import.meta.url)})("react");
    function icon(name) {
      return (props) => React.createElement("svg", { "data-icon": name, ...props });
    }
    export const AlertCircle = icon("alert-circle");
    export const AlertTriangle = icon("alert-triangle");
    export const Bookmark = icon("bookmark");
    export const Languages = icon("languages");
    export const Loader2 = icon("loader-2");
    export const Pencil = icon("pencil");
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
  const segmentEditStubUrl = asModule(
    `export function hasActiveTextSelection() { return false; }
export function computeCaretOffsetFromClick(_container, _x, _y, fallbackLength) { return fallbackLength; }`,
  );
  const popoverStubUrl = asModule(
    `export function Popover({ children }) { return children; }
export function PopoverTrigger({ children }) { return children; }
export function PopoverContent() { return null; }
export function PopoverAnchor({ children }) { return children; }`,
  );
  const rowUrl = asModule(
    await compileTs(
      "../components/bilingual-transcript-row.tsx",
      [
        ['from "react"', `from ${JSON.stringify(reactUrl)}`],
        ['from "lucide-react"', `from ${JSON.stringify(lucideUrl)}`],
        ['from "@/components/ui/popover"', `from ${JSON.stringify(popoverStubUrl)}`],
        ['from "@/lib/classroom-types"', `from ${JSON.stringify(typesUrl)}`],
        ['from "@/lib/transcript-search"', `from ${JSON.stringify(searchUrl)}`],
        ['from "@/lib/segment-edit"', `from ${JSON.stringify(segmentEditStubUrl)}`],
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

function createPersistentFakeIndexedDB() {
  const databases = new Map();
  let openMode = { kind: "ok", error: null };
  const activeConnections = [];

  const keyToString = (key) =>
    Array.isArray(key) ? JSON.stringify(key) : String(key);

  const extractKey = (record, keyPath) => {
    if (Array.isArray(keyPath)) {
      return keyPath.map((part) => record[part]);
    }
    return record[keyPath];
  };

  const factory = {
    open(name, version = 1) {
      if (openMode.kind === "sync-throw") {
        throw openMode.error;
      }
      const req = {
        result: null,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };
      queueMicrotask(() => {
        if (openMode.kind === "async-error") {
          req.error = openMode.error;
          req.onerror?.({ target: req });
          return;
        }
        let state = databases.get(name);
        const needsUpgrade = !state || state.version < version;
        if (!state) {
          state = { version, stores: new Map() };
          databases.set(name, state);
        } else {
          state.version = version;
        }
        let isClosed = false;
        const db = {
          onclose: null,
          onversionchange: null,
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
            if (isClosed) {
              const err = new Error("The database connection is closing.");
              err.name = "InvalidStateError";
              throw err;
            }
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
            const makeReq = (run) => {
              pendingOps++;
              const r = {
                result: undefined,
                error: null,
                onsuccess: null,
                onerror: null,
              };
              queueMicrotask(() => {
                try {
                  if (settled) return;
                  r.result = run();
                  r.onsuccess?.({ target: r });
                } catch (err) {
                  r.error = err;
                  r.onerror?.({ target: r });
                  settled = true;
                  tx.error = err;
                  tx.onerror?.({ target: tx });
                } finally {
                  pendingOps--;
                  scheduleFinishCheck();
                }
              });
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
              objectStore(storeName) {
                const s = state.stores.get(storeName);
                return {
                  put(value) {
                    return makeReq(() => {
                      const rawKey = extractKey(value, s.keyPath);
                      s.rows.set(keyToString(rawKey), { rawKey, value });
                      return rawKey;
                    });
                  },
                  get(key) {
                    return makeReq(() => s.rows.get(keyToString(key))?.value);
                  },
                  delete(key) {
                    return makeReq(() => {
                      s.rows.delete(keyToString(key));
                      return undefined;
                    });
                  },
                  index(indexName) {
                    const indexKeyPath = s.indexes.get(indexName);
                    return {
                      getAllKeys(query) {
                        return makeReq(() => {
                          const keys = [];
                          for (const entry of s.rows.values()) {
                            if (entry.value[indexKeyPath] === query) {
                              keys.push(entry.rawKey);
                            }
                          }
                          return keys;
                        });
                      },
                      getAll(query) {
                        return makeReq(() => {
                          const values = [];
                          for (const entry of s.rows.values()) {
                            if (entry.value[indexKeyPath] === query) {
                              values.push(entry.value);
                            }
                          }
                          return values;
                        });
                      },
                    };
                  },
                };
              },
            };
            return tx;
          },
          close(opts) {
            isClosed = true;
            if (!opts?.silent) {
              db.onclose?.();
            }
          },
        };
        activeConnections.push(db);
        req.result = db;
        if (needsUpgrade) {
          req.onupgradeneeded?.({ target: req });
        }
        req.onsuccess?.({ target: req });
      });
      return req;
    },
  };

  return {
    factory,
    setOpenOk() {
      openMode = { kind: "ok", error: null };
    },
    setOpenSyncError(error) {
      openMode = { kind: "sync-throw", error };
    },
    setOpenAsyncError(error) {
      openMode = { kind: "async-error", error };
    },
    closeLatest() {
      const latest = activeConnections[activeConnections.length - 1];
      if (latest) latest.close();
    },
    closeLatestSilently() {
      const latest = activeConnections[activeConnections.length - 1];
      if (latest) latest.close({ silent: true });
    },
  };
}

test("deleteClassroomAudio propagates SecurityError on IndexedDB reopen, surfaces distinct cleanup failure, and deletes 5-byte recording on retry", async () => {
  const { audioStore } = await loadAudioModules();
  const fakeIdb = createPersistentFakeIndexedDB();
  const store = audioStore.createClassroomAudioStore({
    indexedDB: fakeIdb.factory,
    dbName: "lectureflow-reopen-test",
  });

  const classroomId = "cls-5byte";
  const payload = new Uint8Array([11, 22, 33, 44, 55]);
  const writeRes = await store.appendLiveChunk({
    classroomId,
    sessionIndex: 0,
    blob: new Blob([payload], { type: "audio/webm" }),
    mimeType: "audio/webm",
    timelineStartMs: 0,
    timelineEndMs: 1_000,
    audioStartMs: 0,
    durationMs: 1_000,
  });
  assert.equal(writeRes.ok, true);
  assert.equal(writeRes.totalBytes, 5);

  // 1. Close the underlying DB connection (as on browser/Edge disconnect), then make reopen throw SecurityError synchronously.
  fakeIdb.closeLatest();
  const syncSecErr = new Error("The operation is insecure.");
  syncSecErr.name = "SecurityError";
  fakeIdb.setOpenSyncError(syncSecErr);

  await assert.rejects(
    () => store.deleteClassroomAudio(classroomId),
    (err) => err?.name === "SecurityError",
  );

  // 2. Server trash succeeds while local IndexedDB reopen fails -> distinct cleanup failure is surfaced.
  let remoteDeletes = 0;
  let journalQuarantines = 0;
  const trashRes = await audioStore.trashClassroomAndClearLocalAudio({
    classroomId,
    classroomTitle: "Week 4 Lecture",
    deleteRemote: async () => {
      remoteDeletes++;
    },
    quarantineJournal: async () => {
      journalQuarantines++;
    },
    audioStore: store,
  });
  assert.equal(remoteDeletes, 1);
  assert.equal(journalQuarantines, 1);
  assert.ok(
    trashRes.audioCleanupFailure,
    "must surface distinct audioCleanupFailure when IndexedDB reopen fails",
  );
  assert.equal(trashRes.audioCleanupFailure.classroomId, classroomId);
  assert.equal(trashRes.audioCleanupFailure.classroomTitle, "Week 4 Lecture");
  assert.match(trashRes.audioCleanupFailure.detail ?? "", /SecurityError/);

  const bannerMessage = audioStore.formatLocalAudioCleanupError(
    trashRes.audioCleanupFailure,
  );
  assert.match(bannerMessage, /已移入回收站/);
  assert.match(bannerMessage, /本地音频未能清除/);
  assert.match(bannerMessage, /SecurityError/);

  // 3. Also verify async request.onerror SecurityError is propagated on retry.
  const asyncSecErr = new Error("IndexedDB access denied.");
  asyncSecErr.name = "SecurityError";
  fakeIdb.setOpenAsyncError(asyncSecErr);
  const failedRetry = await audioStore.retryLocalAudioCleanup({
    classroomId,
    classroomTitle: "Week 4 Lecture",
    audioStore: store,
  });
  assert.ok(failedRetry.audioCleanupFailure);
  assert.match(failedRetry.audioCleanupFailure.detail ?? "", /SecurityError/);

  // 4. Restore IndexedDB access and confirm all 5 bytes are still persisted before retry.
  fakeIdb.setOpenOk();
  const stillPresent = await store.getClassroomAudio(classroomId);
  assert.ok(stillPresent, "all 5 bytes must remain readable before retry");
  assert.equal(stillPresent.meta.totalBytes, 5);
  assert.deepEqual(
    new Uint8Array(await stillPresent.sessions[0].blob.arrayBuffer()),
    payload,
  );

  // 5. Retry local deletion after restoring access -> clears persisted audio cleanly.
  const retryRes = await audioStore.retryLocalAudioCleanup({
    classroomId,
    classroomTitle: "Week 4 Lecture",
    audioStore: store,
  });
  assert.equal(retryRes.audioCleanupFailure, null);
  assert.equal(await store.getAudioMetadata(classroomId), null);
  assert.equal(await store.getClassroomAudio(classroomId), null);

  // 6. Verify silent/external DB close (without onclose firing) also reopens and propagates SecurityError.
  const secondId = "cls-5byte-silent-close";
  const secondWrite = await store.appendLiveChunk({
    classroomId: secondId,
    sessionIndex: 0,
    blob: new Blob([payload], { type: "audio/webm" }),
    mimeType: "audio/webm",
    timelineStartMs: 0,
    timelineEndMs: 1_000,
    audioStartMs: 0,
    durationMs: 1_000,
  });
  assert.equal(secondWrite.ok, true);
  fakeIdb.closeLatestSilently();
  fakeIdb.setOpenSyncError(syncSecErr);
  await assert.rejects(
    () => store.deleteClassroomAudio(secondId),
    (err) => err?.name === "SecurityError",
  );
  fakeIdb.setOpenOk();
  const stillThereAfterSilentClose = await store.getClassroomAudio(secondId);
  assert.ok(stillThereAfterSilentClose);
  assert.equal(stillThereAfterSilentClose.meta.totalBytes, 5);
  await store.deleteClassroomAudio(secondId);
  assert.equal(await store.getClassroomAudio(secondId), null);

  // 7. Verify server trash failure aborts before touching local audio.
  const thirdId = "cls-remote-fail";
  await store.appendLiveChunk({
    classroomId: thirdId,
    sessionIndex: 0,
    blob: new Blob([payload], { type: "audio/webm" }),
    mimeType: "audio/webm",
    timelineStartMs: 0,
    timelineEndMs: 1_000,
    audioStartMs: 0,
    durationMs: 1_000,
  });
  await assert.rejects(
    () =>
      audioStore.trashClassroomAndClearLocalAudio({
        classroomId: thirdId,
        classroomTitle: "Remote Fail",
        deleteRemote: async () => {
          throw new Error("Server 500");
        },
        audioStore: store,
      }),
    /Server 500/,
  );
  assert.ok(
    await store.getClassroomAudio(thirdId),
    "local audio must not be deleted when server DELETE fails",
  );
});

test("deleteClassroomAudio and retryLocalAudioCleanup surface indexedDB getter SecurityError on first access of a fresh store, while treating missing indexedDB API as a no-op", async () => {
  const { audioStore } = await loadAudioModules();
  const fakeIdb = createPersistentFakeIndexedDB();
  const originalDesc = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  const classroomId = "cls-fresh-reload-5byte";
  const payload = new Uint8Array([1, 2, 3, 4, 5]);

  try {
    // 1. Store 5 bytes using the default globalThis.indexedDB path, then close the DB as on page reload.
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      writable: true,
      value: fakeIdb.factory,
    });
    const initialStore = audioStore.createClassroomAudioStore();
    const writeRes = await initialStore.appendLiveChunk({
      classroomId,
      sessionIndex: 0,
      blob: new Blob([payload], { type: "audio/webm" }),
      mimeType: "audio/webm",
      timelineStartMs: 0,
      timelineEndMs: 1_000,
      audioStartMs: 0,
      durationMs: 1_000,
    });
    assert.equal(writeRes.ok, true);
    assert.equal(writeRes.totalBytes, 5);
    initialStore.close();
    await Promise.resolve();

    // 2. Create a fresh default store (has never opened successfully) and make window/globalThis.indexedDB getter throw SecurityError on first access.
    const freshStore = audioStore.createClassroomAudioStore();
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      get() {
        const err = new Error("The operation is insecure.");
        err.name = "SecurityError";
        throw err;
      },
    });

    await assert.rejects(
      () => freshStore.deleteClassroomAudio(classroomId),
      (err) => err?.name === "SecurityError",
    );

    const firstAttempt = await audioStore.retryLocalAudioCleanup({
      classroomId,
      classroomTitle: "Reloaded Lecture",
      audioStore: freshStore,
    });
    assert.ok(
      firstAttempt.audioCleanupFailure,
      "fresh store must surface SecurityError on first-access delete instead of returning null",
    );
    assert.equal(firstAttempt.audioCleanupFailure.classroomId, classroomId);
    assert.match(firstAttempt.audioCleanupFailure.detail ?? "", /SecurityError/);

    // 3. Restore indexedDB access and verify all 5 bytes are still persisted before retry.
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      writable: true,
      value: fakeIdb.factory,
    });
    const stillPresent = await freshStore.getClassroomAudio(classroomId);
    assert.ok(stillPresent, "all 5 bytes must remain readable after access is restored");
    assert.equal(stillPresent.meta.totalBytes, 5);
    assert.deepEqual(
      new Uint8Array(await stillPresent.sessions[0].blob.arrayBuffer()),
      payload,
    );

    // 4. Retry local cleanup on the same fresh store -> succeeds and deletes all 5 bytes.
    const retryRes = await audioStore.retryLocalAudioCleanup({
      classroomId,
      classroomTitle: "Reloaded Lecture",
      audioStore: freshStore,
    });
    assert.equal(retryRes.audioCleanupFailure, null);
    assert.equal(await freshStore.getAudioMetadata(classroomId), null);
    assert.equal(await freshStore.getClassroomAudio(classroomId), null);
    freshStore.close();

    // 5. Distinguish a genuinely missing IndexedDB API from an access exception: resolves cleanly without failure.
    delete globalThis.indexedDB;
    const noIdbFreshStore = audioStore.createClassroomAudioStore();
    const missingApiRes = await audioStore.retryLocalAudioCleanup({
      classroomId: "cls-missing-api",
      classroomTitle: "No IDB Environment",
      audioStore: noIdbFreshStore,
    });
    assert.equal(missingApiRes.audioCleanupFailure, null);

    const explicitNullStore = audioStore.createClassroomAudioStore({
      indexedDB: null,
    });
    const explicitNullRes = await audioStore.retryLocalAudioCleanup({
      classroomId: "cls-null-api",
      classroomTitle: "Explicit Null IDB",
      audioStore: explicitNullStore,
    });
    assert.equal(explicitNullRes.audioCleanupFailure, null);
  } finally {
    if (originalDesc) {
      Object.defineProperty(globalThis, "indexedDB", originalDesc);
    } else {
      delete globalThis.indexedDB;
    }
  }
});

test("LiveAudioRecorder serializes stop() racing attachStream() and overlapping attachStream() calls without zombies or dual writers", async () => {
  const { audioStore, recorder } = await loadAudioModules();

  const instances = [];
  let deferredStopResolvers = [];
  let onStopEntered = null;

  class DeferredStopMediaRecorder {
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
      instances.push(this);
    }
    start() {
      this.state = "recording";
    }
    stop() {
      const finish = () => {
        if (this.state === "inactive") return;
        this.state = "inactive";
        this.ondataavailable?.({
          data: new Blob([`chunk-${this.stream.id}`], { type: this.mimeType }),
        });
        this.onstop?.();
      };
      deferredStopResolvers.push(finish);
      onStopEntered?.();
    }
  }

  function waitForStopEntered() {
    if (deferredStopResolvers.length > 0) return Promise.resolve();
    return new Promise((resolve) => {
      onStopEntered = () => {
        onStopEntered = null;
        resolve();
      };
    });
  }

  // Scenario 1: stop() while attachStream(stream2) is awaiting stopActiveRecorder() for stream1
  const store1 = audioStore.createMemoryAudioStore();
  let wallMs = 1_000;
  const live1 = new recorder.LiveAudioRecorder({
    classroomId: "cls-race-stop",
    store: store1,
    recorderCtor: DeferredStopMediaRecorder,
    now: () => wallMs,
  });

  await live1.attachStream({ id: "s1" }, 0);
  assert.equal(instances.length, 1);
  assert.equal(instances[0].state, "recording");

  wallMs = 4_000;
  const stopEntered1 = waitForStopEntered();
  const attachP = live1.attachStream({ id: "s2" }, 3_000);
  // Wait until attachStream(s2) enters stopActiveRecorder() on s1
  await stopEntered1;
  const stopP = live1.stop();

  // Finish s1's deferred stop
  assert.equal(deferredStopResolvers.length, 1);
  deferredStopResolvers.shift()();
  await Promise.all([attachP, stopP]);

  assert.equal(
    instances.length,
    1,
    "stop() during attachStream() must never create or start a second MediaRecorder",
  );
  assert.equal(
    instances.filter((r) => r.state === "recording").length,
    0,
    "Zero zombie MediaRecorder instances may remain in recording state after stop()",
  );

  // Scenario 2: overlapping attachStream() calls leave at most one active recorder on the latest stream
  instances.length = 0;
  deferredStopResolvers = [];
  const store2 = audioStore.createMemoryAudioStore();
  const live2 = new recorder.LiveAudioRecorder({
    classroomId: "cls-race-overlap",
    store: store2,
    recorderCtor: DeferredStopMediaRecorder,
    now: () => wallMs,
  });

  const sA = { id: "sA" };
  const sB = { id: "sB" };
  const sC = { id: "sC" };
  await live2.attachStream(sA, 0);
  assert.equal(instances.length, 1);

  wallMs = 7_000;
  const stopEntered2 = waitForStopEntered();
  const pB = live2.attachStream(sB, 3_000);
  const pC = live2.attachStream(sC, 3_500);
  await stopEntered2;

  // Complete sA's stop; sB must be skipped because sC superseded it
  assert.equal(deferredStopResolvers.length, 1);
  deferredStopResolvers.shift()();
  await Promise.all([pB, pC]);

  const recording = instances.filter((r) => r.state === "recording");
  assert.equal(recording.length, 1, "At most one MediaRecorder may be active");
  assert.equal(
    recording[0].stream,
    sC,
    "Active MediaRecorder must record the latest stream",
  );
  assert.equal(
    instances.length,
    2,
    "Superseded attachStream(sB) must not construct an intermediate MediaRecorder",
  );

  const stopEntered3 = waitForStopEntered();
  const stop2P = live2.stop();
  await stopEntered3;
  while (deferredStopResolvers.length > 0) {
    deferredStopResolvers.shift()();
  }
  await stop2P;
  assert.equal(instances.filter((r) => r.state === "recording").length, 0);
});

test("LiveAudioRecorder.stop() awaits attachStream(null) final chunk write so immediate resume allocates sessionIndex = 1", async () => {
  const { audioStore, recorder } = await loadAudioModules();

  const baseStore = audioStore.createMemoryAudioStore();
  let releaseFirstWrite;
  let appendCalls = 0;
  const delayedStore = {
    ...baseStore,
    async appendLiveChunk(params) {
      appendCalls += 1;
      if (appendCalls === 1) {
        await new Promise((resolve) => {
          releaseFirstWrite = resolve;
        });
      }
      return baseStore.appendLiveChunk(params);
    },
  };

  class SyncStopRecorder {
    static isTypeSupported(mime) {
      return mime === "audio/webm;codecs=opus";
    }
    constructor(stream, options) {
      this.stream = stream;
      this.mimeType = options?.mimeType || "audio/webm;codecs=opus";
      this.state = "inactive";
      this.ondataavailable = null;
      this.onstop = null;
      this.onerror = null;
    }
    start() {
      this.state = "recording";
    }
    stop() {
      this.state = "inactive";
      this.ondataavailable?.({
        data: new Blob([`webm-${this.stream.id}`], { type: this.mimeType }),
      });
      this.onstop?.();
    }
  }

  let wallMs = 1_000;
  const first = new recorder.LiveAudioRecorder({
    classroomId: "cls-resume-collision",
    store: delayedStore,
    recorderCtor: SyncStopRecorder,
    now: () => wallMs,
  });

  await first.attachStream({ id: "session-0" }, 0);
  wallMs = 6_000;

  // Detach stream then immediately call stop() while the final chunk write is still in flight
  const detachP = first.attachStream(null, 5_000);
  const stopP = first.stop();

  let stopResolved = false;
  void stopP.then(() => {
    stopResolved = true;
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(
    stopResolved,
    false,
    "stop() must wait for the in-flight final chunk write from attachStream(null)",
  );

  // Release the pending IndexedDB write
  releaseFirstWrite();
  await Promise.all([detachP, stopP]);
  assert.equal(stopResolved, true);

  // Immediate resume creates a new LiveAudioRecorder for the same classroom
  const resumed = new recorder.LiveAudioRecorder({
    classroomId: "cls-resume-collision",
    store: delayedStore,
    recorderCtor: SyncStopRecorder,
    now: () => wallMs,
  });
  wallMs = 10_000;
  await resumed.attachStream({ id: "session-1" }, 9_000);
  wallMs = 14_000;
  await resumed.stop();

  const loaded = await baseStore.getClassroomAudio("cls-resume-collision");
  assert.ok(loaded);
  assert.equal(
    loaded.sessions.length,
    2,
    "Resumed recording must produce two separate WebM sessions without colliding on sessionIndex = 0",
  );
  assert.deepEqual(
    loaded.sessions.map((s) => s.sessionIndex),
    [0, 1],
  );
  assert.equal(await loaded.sessions[0].blob.text(), "webm-session-0");
  assert.equal(await loaded.sessions[1].blob.text(), "webm-session-1");
});

test("LiveAudioRecorder ignores late ondataavailable events after the 1500ms stop timeout without stamping prior session with newer offsets", async (t) => {
  const { audioStore, recorder } = await loadAudioModules();

  const instances = [];
  let resolveHungStopCalled;
  const hungStopCalled = new Promise((resolve) => {
    resolveHungStopCalled = resolve;
  });
  class HangingStopRecorder {
    static isTypeSupported(mime) {
      return mime === "audio/webm;codecs=opus";
    }
    constructor(stream, options) {
      this.stream = stream;
      this.mimeType = options?.mimeType || "audio/webm;codecs=opus";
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
      if (this.stream.id === "hung-0") {
        // Intentionally never fire onstop so stopActiveRecorder hits its 1500ms timeout
        resolveHungStopCalled();
        return;
      }
      this.state = "inactive";
      this.ondataavailable?.({
        data: new Blob(["session-1-data"], { type: this.mimeType }),
      });
      this.onstop?.();
    }
  }

  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const store = audioStore.createMemoryAudioStore();
    let wallMs = 1_000;
    const live = new recorder.LiveAudioRecorder({
      classroomId: "cls-late-chunk",
      store,
      recorderCtor: HangingStopRecorder,
      now: () => wallMs,
    });

    await live.attachStream({ id: "hung-0" }, 0);
    wallMs = 5_000;
    instances[0].ondataavailable({
      data: new Blob(["session-0-initial"], { type: "audio/webm;codecs=opus" }),
    });

    // Switch to stream 1 at timeline 20_000; hung-0 times out after 1500ms
    const switchP = live.attachStream({ id: "healthy-1" }, 20_000);
    await hungStopCalled;
    t.mock.timers.tick(1500);
    await switchP;

    assert.equal(instances.length, 2);

    // Late ondataavailable from closed hung-0 fires AFTER session 1 is active
    wallMs = 25_000;
    instances[0].ondataavailable({
      data: new Blob(["stale-late-chunk"], { type: "audio/webm;codecs=opus" }),
    });

    wallMs = 28_000;
    await live.stop();

    const loaded = await store.getClassroomAudio("cls-late-chunk");
    assert.ok(loaded);
    assert.equal(loaded.sessions.length, 2);
    assert.equal(
      await loaded.sessions[0].blob.text(),
      "session-0-initial",
      "Late ondataavailable from closed recorder must be ignored",
    );
    assert.equal(await loaded.sessions[1].blob.text(), "session-1-data");
    const seg0 = loaded.meta.timelineSegments.find((s) => s.sessionIndex === 0);
    const seg1 = loaded.meta.timelineSegments.find((s) => s.sessionIndex === 1);
    assert.ok(seg0 && seg1);
    assert.equal(seg0.timelineStartMs, 0);
    assert.equal(seg0.durationMs, 4_000);
    assert.equal(seg1.timelineStartMs, 20_000);
    assert.equal(seg1.audioStartMs, 4_000);
  } finally {
    t.mock.timers.reset();
  }
});

test("MicCapture.rebind() emits onStream(null) before stopping old tracks, prevents 8000ms rebind drift, and detaches on post-stream failure", async () => {
  const { audioStore, recorder } = await loadAudioModules();
  const micUrl = asModule(await compileTs("../lib/mic-capture.ts"));
  const { MicCapture } = await import(micUrl);

  const events = [];
  let wallMs = 1_000;
  let gumCall = 0;
  let shouldFailContext = false;

  function makeStream(id) {
    const track = {
      id: `track-${id}`,
      readyState: "live",
      muted: false,
      onended: null,
      onmute: null,
      onunmute: null,
      stop() {
        this.readyState = "ended";
        events.push(`track-stop:${id}`);
      },
      getSettings() {
        return { deviceId: id };
      },
    };
    return {
      id,
      getTracks: () => [track],
      getAudioTracks: () => [track],
    };
  }

  class FakeAudioContext {
    constructor() {
      this.state = "running";
      this.destination = {};
      this.audioWorklet = {
        addModule: async () => {
          if (shouldFailContext) {
            throw new Error("worklet load failed");
          }
        },
      };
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
  class FakeAudioWorkletNode {
    constructor() {
      this.port = { postMessage() {}, onmessage: null };
    }
    connect() {}
    disconnect() {}
  }
  class FakeMediaRecorder {
    static isTypeSupported(mime) {
      return mime === "audio/webm;codecs=opus";
    }
    constructor(stream, options) {
      this.stream = stream;
      this.mimeType = options?.mimeType || "audio/webm;codecs=opus";
      this.state = "inactive";
      this.ondataavailable = null;
      this.onstop = null;
      this.onerror = null;
    }
    start() {
      this.state = "recording";
    }
    stop() {
      this.state = "inactive";
      this.ondataavailable?.({
        data: new Blob([`audio-${this.stream.id}`], { type: this.mimeType }),
      });
      this.onstop?.();
    }
  }

  const originals = {
    AudioContext: globalThis.AudioContext,
    AudioWorkletNode: globalThis.AudioWorkletNode,
    navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
  };
  Object.assign(globalThis, {
    AudioContext: FakeAudioContext,
    AudioWorkletNode: FakeAudioWorkletNode,
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: async () => {
          gumCall += 1;
          if (gumCall === 1) return makeStream("mic-1");
          if (gumCall === 2) {
            // Allow onStream(null) detach transition to run before the 8000ms getUserMedia delay elapses
            await new Promise((r) => setTimeout(r, 0));
            wallMs += 8_000;
            return makeStream("mic-2");
          }
          return makeStream("mic-3");
        },
      },
    },
  });

  try {
    const store = audioStore.createMemoryAudioStore();
    const liveRecorder = new recorder.LiveAudioRecorder({
      classroomId: "cls-rebind-drift",
      store,
      recorderCtor: FakeMediaRecorder,
      now: () => wallMs,
    });

    const mic = new MicCapture(() => {});
    const onStreamCalls = [];
    await mic.start("mic-1", {
      onFrame() {},
      onEnded() {},
      onStream(stream) {
        const label = stream ? stream.id : "null";
        events.push(`onStream:${label}`);
        onStreamCalls.push(label);
        void liveRecorder.attachStream(stream, wallMs - 1_000);
      },
    });

    // Allow initial attachStream(mic-1) to start recording, then record 5000ms
    await new Promise((r) => setTimeout(r, 0));
    wallMs = 6_000;
    const rebound = await mic.rebind("mic-2");
    assert.equal(rebound, true);

    // Allow attachStream(mic-2) to start recording, then record 4000ms
    await new Promise((r) => setTimeout(r, 0));
    wallMs = 18_000;
    await mic.release();
    await liveRecorder.stop();

    // Verify onStream(null) happened BEFORE track-stop:mic-1
    const detachIdx = events.indexOf("onStream:null");
    const stopTrackIdx = events.indexOf("track-stop:mic-1");
    assert.ok(detachIdx !== -1, "onStream(null) must be emitted on rebind");
    assert.ok(stopTrackIdx !== -1, "old track must be stopped on rebind");
    assert.ok(
      detachIdx < stopTrackIdx,
      `onStream(null) must fire before stopping old tracks, got: ${events.join(", ")}`,
    );

    const loaded = await store.getClassroomAudio("cls-rebind-drift");
    assert.ok(loaded);
    assert.equal(loaded.sessions.length, 2);
    assert.equal(
      loaded.meta.timelineSegments[0].durationMs,
      5_000,
      "Session 0 durationMs must reflect only active capture time without 8000ms rebind inflation",
    );
    assert.equal(
      loaded.meta.timelineSegments[1].audioStartMs,
      5_000,
      "Session 1 audioStartMs must align immediately after session 0 without rebind drift",
    );
    assert.equal(loaded.meta.timelineSegments[1].durationMs, 4_000);

    // Verify failed rebind after stream activation also emits onStream(null) before releasing tracks
    events.length = 0;
    onStreamCalls.length = 0;
    const mic2 = new MicCapture(() => {});
    shouldFailContext = true;
    await assert.rejects(
      () =>
        mic2.start("mic-3", {
          onFrame() {},
          onEnded() {},
          onStream(stream) {
            const label = stream ? stream.id : "null";
            events.push(`onStream:${label}`);
            onStreamCalls.push(label);
          },
        }),
      /worklet load failed/,
    );
    assert.deepEqual(onStreamCalls, ["mic-3", "null"]);
    assert.ok(
      events.indexOf("onStream:null") < events.indexOf("track-stop:mic-3"),
      "catch path must emit onStream(null) before releasing stream tracks",
    );
  } finally {
    Object.assign(globalThis, {
      AudioContext: originals.AudioContext,
      AudioWorkletNode: originals.AudioWorkletNode,
    });
    if (originals.navigator) {
      Object.defineProperty(globalThis, "navigator", originals.navigator);
    } else {
      delete globalThis.navigator;
    }
  }
});

test("hooks/use-classroom.ts tracks audio stop drains across stop paths and awaits them in start()", async () => {
  const source = await readFile(
    new URL("../hooks/use-classroom.ts", import.meta.url),
    "utf8",
  );

  assert.match(
    source,
    /audioStopPromiseRef\s*=\s*useRef<Promise<void>\s*\|\s*null>\(null\)/,
    "useClassroom must track pending audio stop promises in audioStopPromiseRef",
  );
  assert.match(
    source,
    /const stopAudioRecorder\s*=\s*useCallback/,
    "useClassroom must centralize tracked audio recorder stops",
  );

  // start() must await audioStopPromiseRef before reading retainedAudioEndMs and creating LiveAudioRecorder
  const waitIdx = source.indexOf("while (audioStopPromiseRef.current)");
  const metaIdx = source.indexOf("const retainedAudioEndMs =");
  const ctorIdx = source.indexOf("new LiveAudioRecorder({");
  assert.ok(waitIdx !== -1, "start() must await audioStopPromiseRef.current");
  assert.ok(
    waitIdx < metaIdx && metaIdx < ctorIdx,
    "start() must await audioStopPromiseRef before reading retainedAudioEndMs and constructing LiveAudioRecorder",
  );

  // onState("stopped"), cancelConnect(), and stop() (including !active) must route through stopAudioRecorder
  const onStateMatch = source.match(/onState:\s*\(s\)\s*=>\s*\{[\s\S]*?\n\s{8}\},/);
  assert.ok(onStateMatch);
  assert.match(onStateMatch[0], /void stopAudioRecorder\(liveAudioRecorder\);/);

  const cancelMatch = source.match(
    /async function cancelConnect\(\)\s*\{[\s\S]*?\n\s{2}\}/,
  );
  assert.ok(cancelMatch);
  assert.match(cancelMatch[0], /stopAudioRecorder\(activeAudio\)/);

  const stopMatch = source.match(
    /async function stop\(\)\s*\{[\s\S]*?\n\s{2}\}/,
  );
  assert.ok(stopMatch);
  assert.match(
    stopMatch[0],
    /if \(!active\)\s*\{[\s\S]*?const audioStop = stopAudioRecorder\(activeAudio\);[\s\S]*?await audioStop;/,
    "stop() !active branch must track and await audio stop drain",
  );
});

test("LiveAudioRecorder cancels pending metadata lookup on stop() before resolution, ignores late resolution after stop(), and preserves active recorder write drain", async () => {
  const { audioStore, recorder } = await loadAudioModules();

  const instances = [];
  class TrackingMediaRecorder {
    static isTypeSupported(mime) {
      return mime === "audio/webm;codecs=opus";
    }
    constructor(stream, options) {
      this.stream = stream;
      this.mimeType = options?.mimeType || "audio/webm;codecs=opus";
      this.state = "inactive";
      this.ondataavailable = null;
      this.onstop = null;
      this.onerror = null;
      this.startCalls = 0;
      instances.push(this);
    }
    start() {
      this.startCalls += 1;
      this.state = "recording";
    }
    stop() {
      this.state = "inactive";
      this.ondataavailable?.({
        data: new Blob([`final-${this.stream.id}`], { type: this.mimeType }),
      });
      this.onstop?.();
    }
  }

  // Case 1: getAudioMetadata() is blocked (e.g. pending IndexedDB deleteDatabase);
  // stop() must resolve immediately before metadata resolves, and late resolution
  // after stop() must never construct or start a MediaRecorder.
  const baseStore1 = audioStore.createMemoryAudioStore();
  let resolveMetadata1;
  let metadataRequested1;
  const metadataRequestedPromise1 = new Promise((resolve) => {
    metadataRequested1 = resolve;
  });
  let appendCalls1 = 0;
  const blockedStore1 = {
    ...baseStore1,
    getAudioMetadata() {
      metadataRequested1();
      return new Promise((resolve) => {
        resolveMetadata1 = resolve;
      });
    },
    async appendLiveChunk(params) {
      appendCalls1 += 1;
      return baseStore1.appendLiveChunk(params);
    },
  };

  const live1 = new recorder.LiveAudioRecorder({
    classroomId: "cls-blocked-idb-stop",
    store: blockedStore1,
    recorderCtor: TrackingMediaRecorder,
    now: () => 1_000,
  });

  const attachP1 = live1.attachStream({ id: "mic-blocked" }, 0);
  await metadataRequestedPromise1;

  // stop() while getAudioMetadata() is still unresolved must resolve immediately
  let stopResolved1 = false;
  const stopP1 = live1.stop().then(() => {
    stopResolved1 = true;
  });

  await Promise.race([
    Promise.all([attachP1, stopP1]),
    new Promise((_, reject) =>
      setTimeout(
        () => reject(new Error("stop() hung behind pending getAudioMetadata()")),
        200,
      ),
    ),
  ]);
  assert.equal(stopResolved1, true, "stop() must resolve before metadata lookup settles");
  assert.equal(instances.length, 0, "No MediaRecorder should be created before metadata resolves");

  // Resolve getAudioMetadata() AFTER stop() has already completed
  resolveMetadata1({
    classroomId: "cls-blocked-idb-stop",
    durationMs: 12_000,
    timelineSegments: [
      {
        sessionIndex: 0,
        timelineStartMs: 0,
        timelineEndMs: 12_000,
        audioStartMs: 0,
        durationMs: 12_000,
        mimeType: "audio/webm;codecs=opus",
        startChunkIndex: 0,
        endChunkIndex: 0,
      },
    ],
  });
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(
    instances.length,
    0,
    "Late getAudioMetadata() resolution after stop() must never construct a MediaRecorder",
  );
  assert.equal(appendCalls1, 0, "Cancelled startup must never write audio chunks");

  // Case 2: Once initialization completes and a MediaRecorder is active,
  // stop() still preserves the final chunk and awaits the writeChain drain.
  instances.length = 0;
  const baseStore2 = audioStore.createMemoryAudioStore();
  let resolveMetadata2;
  let metadataRequested2;
  const metadataRequestedPromise2 = new Promise((resolve) => {
    metadataRequested2 = resolve;
  });
  let releaseWrite2;
  let writeStarted2;
  const writeStartedPromise2 = new Promise((resolve) => {
    writeStarted2 = resolve;
  });
  const delayedStore2 = {
    ...baseStore2,
    getAudioMetadata() {
      metadataRequested2();
      return new Promise((resolve) => {
        resolveMetadata2 = resolve;
      });
    },
    async appendLiveChunk(params) {
      writeStarted2();
      await new Promise((resolve) => {
        releaseWrite2 = resolve;
      });
      return baseStore2.appendLiveChunk(params);
    },
  };

  let wallMs = 2_000;
  const live2 = new recorder.LiveAudioRecorder({
    classroomId: "cls-active-drain-after-init",
    store: delayedStore2,
    recorderCtor: TrackingMediaRecorder,
    now: () => wallMs,
  });

  const attach2a = live2.attachStream({ id: "mic-old" }, 0);
  await metadataRequestedPromise2;
  // Superseding attachStream cancels the first pre-recorder wait and takes over
  const attach2b = live2.attachStream({ id: "mic-latest" }, 500);
  resolveMetadata2(null);
  await Promise.all([attach2a, attach2b]);

  assert.equal(instances.length, 1);
  assert.equal(instances[0].stream.id, "mic-latest");
  assert.equal(instances[0].state, "recording");

  wallMs = 6_000;
  let stopResolved2 = false;
  const stopP2 = live2.stop().then(() => {
    stopResolved2 = true;
  });
  await writeStartedPromise2;
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(
    stopResolved2,
    false,
    "stop() for an active recorder must still wait for the final chunk write drain",
  );

  releaseWrite2();
  await stopP2;
  assert.equal(stopResolved2, true);

  const loaded = await baseStore2.getClassroomAudio("cls-active-drain-after-init");
  assert.ok(loaded);
  assert.equal(loaded.sessions.length, 1);
  assert.equal(await loaded.sessions[0].blob.text(), "final-mic-latest");
  assert.equal(loaded.meta.durationMs, 4_000);
});

test("LiveAudioRecorder.stop() retries a transient final-chunk write failure in order and drains before resolving", async () => {
  const { audioStore, recorder } = await loadAudioModules();

  const instances = [];
  class FinalFlushMediaRecorder {
    static isTypeSupported(mime) {
      return mime === "audio/webm;codecs=opus";
    }
    constructor(stream, options) {
      this.stream = stream;
      this.mimeType = options?.mimeType || "audio/webm;codecs=opus";
      this.state = "inactive";
      this.ondataavailable = null;
      this.onstop = null;
      this.onerror = null;
      instances.push(this);
    }
    start() {
      this.state = "recording";
    }
    emitChunk(label) {
      this.ondataavailable?.({
        data: new Blob([label], { type: this.mimeType }),
      });
    }
    stop() {
      this.state = "inactive";
      this.ondataavailable?.({
        data: new Blob([`final-${this.stream.id}`], { type: this.mimeType }),
      });
      this.onstop?.();
    }
  }

  const backingStore = audioStore.createMemoryAudioStore();
  const attemptedLabels = [];
  let finalChunkAttempts = 0;
  let releaseFinalRetry;
  let finalRetryReached;
  const finalRetryReachedPromise = new Promise((resolve) => {
    finalRetryReached = resolve;
  });

  const flakyFinalStore = {
    ...backingStore,
    async appendLiveChunk(input) {
      const label = await input.blob.text();
      attemptedLabels.push(label);
      if (label === "final-mic-1") {
        finalChunkAttempts += 1;
        if (finalChunkAttempts === 1) {
          return {
            ok: false,
            reason: "error",
            message: "transient final-chunk write failure",
          };
        }
        if (finalChunkAttempts === 2) {
          throw new Error("transient final-chunk exception");
        }
        finalRetryReached();
        await new Promise((resolve) => {
          releaseFinalRetry = resolve;
        });
      }
      return backingStore.appendLiveChunk(input);
    },
  };

  const warnings = [];
  let wallMs = 1_000;
  const live1 = new recorder.LiveAudioRecorder({
    classroomId: "cls-transient-final-write-stop",
    store: flakyFinalStore,
    recorderCtor: FinalFlushMediaRecorder,
    retryDelayMs: 5,
    now: () => wallMs,
    onWarning: (msg) => warnings.push(msg),
  });

  await live1.attachStream({ id: "mic-1" }, 0);
  const rec1 = instances[instances.length - 1];
  wallMs = 4_000;
  rec1.emitChunk("WEBM-HEADER|");

  wallMs = 7_500;
  let stopResolved = false;
  const stopPromise = live1.stop().then(() => {
    stopResolved = true;
  });

  // Wait until the third (succeeding) retry attempt of the final chunk is in flight
  await finalRetryReachedPromise;
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(
    stopResolved,
    false,
    "stop() must not resolve before the retried final chunk finishes writing",
  );

  releaseFinalRetry();
  await stopPromise;
  assert.equal(stopResolved, true);
  assert.equal(rec1.state, "inactive");
  assert.equal(warnings.length, 0);
  assert.deepEqual(attemptedLabels, [
    "WEBM-HEADER|",
    "final-mic-1",
    "final-mic-1",
    "final-mic-1",
  ]);

  const savedAfterStop = await backingStore.getClassroomAudio(
    "cls-transient-final-write-stop",
  );
  assert.ok(savedAfterStop);
  assert.equal(savedAfterStop.meta.chunkCount, 2);
  assert.equal(savedAfterStop.meta.durationMs, 6_500);
  assert.equal(savedAfterStop.sessions.length, 1);
  assert.equal(savedAfterStop.sessions[0].sessionIndex, 0);
  assert.equal(
    await savedAfterStop.sessions[0].blob.text(),
    "WEBM-HEADER|final-mic-1",
  );

  // Immediately resuming on the same classroom must allocate sessionIndex = 1
  wallMs = 10_000;
  const live2 = new recorder.LiveAudioRecorder({
    classroomId: "cls-transient-final-write-stop",
    store: backingStore,
    recorderCtor: FinalFlushMediaRecorder,
    retryDelayMs: 5,
    now: () => wallMs,
  });
  await live2.attachStream({ id: "mic-2" }, 10_000);
  wallMs = 12_000;
  await live2.stop();

  const savedAfterResume = await backingStore.getClassroomAudio(
    "cls-transient-final-write-stop",
  );
  assert.ok(savedAfterResume);
  assert.equal(savedAfterResume.sessions.length, 2);
  assert.deepEqual(
    savedAfterResume.sessions.map((s) => s.sessionIndex),
    [0, 1],
  );
  assert.equal(await savedAfterResume.sessions[1].blob.text(), "final-mic-2");
});

test("findActiveSegmentId binary search matches linear scan across sorted, duplicate, tolerance, and unsorted inputs", async () => {
  const { timeline } = await loadAudioModules();

  function referenceLinearScan(segments, timelineMs) {
    if (timelineMs === null || !Number.isFinite(timelineMs) || !segments.length) {
      return null;
    }
    const target = Math.max(0, timelineMs) + 250;
    let activeId = null;
    let activeOffset = -1;
    for (const seg of segments) {
      if (seg.offset_ms <= target && seg.offset_ms >= activeOffset) {
        activeOffset = seg.offset_ms;
        activeId = seg.id;
      }
    }
    return activeId ?? segments[0]?.id ?? null;
  }

  // 1. Sorted with duplicates and non-zero start offset
  const sortedWithDuplicates = [
    { id: "s0", offset_ms: 1_000 },
    { id: "s1", offset_ms: 5_000 },
    { id: "s2", offset_ms: 5_000 },
    { id: "s3", offset_ms: 12_000 },
    { id: "s4", offset_ms: 12_000 },
    { id: "s5", offset_ms: 30_000 },
  ];
  const probeTimes = [
    null,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    -500,
    0,
    749,
    750,
    999,
    1_000,
    4_749,
    4_750,
    5_000,
    11_749,
    11_750,
    12_000,
    29_749,
    29_750,
    30_000,
    99_999,
  ];
  for (const t of probeTimes) {
    assert.equal(
      timeline.findActiveSegmentId(sortedWithDuplicates, t),
      referenceLinearScan(sortedWithDuplicates, t),
      `mismatch for sortedWithDuplicates at t=${String(t)}`,
    );
  }

  // 2. Unsorted fallback must match linear scan exactly
  const unsorted = [
    { id: "u0", offset_ms: 15_000 },
    { id: "u1", offset_ms: 3_000 },
    { id: "u2", offset_ms: 25_000 },
    { id: "u3", offset_ms: 3_000 },
    { id: "u4", offset_ms: 10_000 },
  ];
  for (const t of [0, 2_750, 3_000, 9_800, 14_900, 20_000, 30_000]) {
    assert.equal(
      timeline.findActiveSegmentId(unsorted, t),
      referenceLinearScan(unsorted, t),
      `mismatch for unsorted at t=${String(t)}`,
    );
  }

  // 3. Large 3,000-segment sorted array parity
  const largeSorted = Array.from({ length: 3_000 }, (_, i) => ({
    id: `seg-${i}`,
    offset_ms: i * 5_000,
  }));
  for (let tick = 0; tick < 240; tick++) {
    const t = tick * 250;
    assert.equal(
      timeline.findActiveSegmentId(largeSorted, t),
      referenceLinearScan(largeSorted, t),
    );
  }
  assert.equal(timeline.findActiveSegmentId(largeSorted, 14_995_000), "seg-2999");
});

test("buildAudioTimelineIndex and playbackPositionToTimelineMs match across multi-session and pause-gap timelines", async () => {
  const { timeline } = await loadAudioModules();

  const segments = [
    {
      sessionIndex: 0,
      timelineStartMs: 0,
      timelineEndMs: 20_000,
      audioStartMs: 0,
      durationMs: 20_000,
      mimeType: "audio/webm",
      startChunkIndex: 0,
      endChunkIndex: 3,
    },
    {
      sessionIndex: 0,
      timelineStartMs: 35_000,
      timelineEndMs: 55_000,
      audioStartMs: 20_000,
      durationMs: 20_000,
      mimeType: "audio/webm",
      startChunkIndex: 4,
      endChunkIndex: 7,
    },
    {
      sessionIndex: 1,
      timelineStartMs: 70_000,
      timelineEndMs: 100_000,
      audioStartMs: 40_000,
      durationMs: 30_000,
      mimeType: "audio/mpeg",
      startChunkIndex: 8,
      endChunkIndex: 10,
    },
  ];

  const index = timeline.buildAudioTimelineIndex(segments);
  assert.equal(index.sessionBaseAudioMs.get(0), 0);
  assert.equal(index.sessionBaseAudioMs.get(1), 40_000);

  const probes = [
    [0, -100, 0],
    [0, 0, 0],
    [0, 12_500, 12_500],
    [0, 20_000, 35_000],
    [0, 25_000, 40_000],
    [0, 40_000, 55_000],
    [1, 0, 70_000],
    [1, 15_000, 85_000],
    [1, 30_000, 100_000],
    [99, 4_200, 4_200],
  ];

  for (const [sessionIndex, offsetMs, expected] of probes) {
    assert.equal(
      timeline.playbackPositionToTimelineMs(sessionIndex, offsetMs, segments),
      expected,
    );
    assert.equal(
      timeline.playbackPositionToTimelineMs(sessionIndex, offsetMs, index),
      expected,
    );
  }
  assert.equal(timeline.playbackPositionToTimelineMs(0, 1_234, []), 1_234);
  assert.equal(
    timeline.playbackPositionToTimelineMs(0, 1_234, timeline.buildAudioTimelineIndex([])),
    1_234,
  );
});

test("useRecordAudioPlayer isolates 4 Hz playback ticks in playbackTimeStore and keeps handlers stable", async () => {
  const { audioStore } = await loadAudioModules();
  const memoryStore = audioStore.createMemoryAudioStore();

  await memoryStore.saveMediaBlob({
    classroomId: "cls-iso",
    blob: new Blob(["session-0-bytes"], { type: "audio/mpeg" }),
    source: "import",
    fileName: "part-1.mp3",
    mimeType: "audio/mpeg",
    durationMs: 30_000,
    timelineStartMs: 0,
    append: false,
  });
  await memoryStore.saveMediaBlob({
    classroomId: "cls-iso",
    blob: new Blob(["session-1-bytes"], { type: "audio/mpeg" }),
    source: "import",
    fileName: "part-2.mp3",
    mimeType: "audio/mpeg",
    durationMs: 30_000,
    timelineStartMs: 30_000,
    append: true,
  });

  const depsEqual = (a, b) =>
    Array.isArray(a) &&
    Array.isArray(b) &&
    a.length === b.length &&
    a.every((v, i) => Object.is(v, b[i]));

  const stateValues = [];
  const refs = [];
  const memos = [];
  const effects = [];
  let stateCursor = 0;
  let refCursor = 0;
  let memoCursor = 0;
  let effectCursor = 0;
  let stateChangeCount = 0;

  const reactHarnessUrl = asModule(`
    const hooks = globalThis.__isoAudioHookHarness;
    export function useState(init) { return hooks.useState(init); }
    export function useRef(init) { return hooks.useRef(init); }
    export function useMemo(fn, deps) { return hooks.useMemo(fn, deps); }
    export function useCallback(fn, deps) { return hooks.useMemo(() => fn, deps); }
    export function useEffect(fn, deps) { hooks.useEffect(fn, deps); }
  `);

  globalThis.__isoAudioHookHarness = {
    useState(init) {
      const idx = stateCursor++;
      if (!(idx in stateValues)) {
        stateValues[idx] = typeof init === "function" ? init() : init;
      }
      const setState = (next) => {
        const nextVal =
          typeof next === "function" ? next(stateValues[idx]) : next;
        if (!Object.is(stateValues[idx], nextVal)) {
          stateValues[idx] = nextVal;
          stateChangeCount += 1;
        }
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
    useMemo(fn, deps) {
      const idx = memoCursor++;
      const prev = memos[idx];
      if (prev && depsEqual(prev.deps, deps)) {
        return prev.value;
      }
      const value = fn();
      memos[idx] = { deps, value };
      return value;
    },
    useEffect(fn, deps) {
      const idx = effectCursor++;
      effects[idx] = { fn, deps };
    },
  };

  globalThis.__isoAudioMemoryStore = memoryStore;
  globalThis.__isoAudioApplyDuration = audioStore.applySessionDurationUpdate;
  globalThis.__isoAudioMaxBytes = audioStore.MAX_AUDIO_STORE_BYTES;

  const audioStoreProxyUrl = asModule(`
    export const MAX_AUDIO_STORE_BYTES = globalThis.__isoAudioMaxBytes;
    export const applySessionDurationUpdate = globalThis.__isoAudioApplyDuration;
    export function getClassroomAudioStore() {
      return globalThis.__isoAudioMemoryStore;
    }
  `);
  const timelineUrl = asModule(await compileTs("../lib/audio-timeline.ts"));
  const mediaDemuxerUrl = await getMediaDemuxerUrl();
  const hookCode = (await compileTs("../hooks/use-record-audio-player.ts"))
    .replace('from "react"', `from ${JSON.stringify(reactHarnessUrl)}`)
    .replace('from "@/lib/audio-store"', `from ${JSON.stringify(audioStoreProxyUrl)}`)
    .replace('from "@/lib/audio-timeline"', `from ${JSON.stringify(timelineUrl)}`)
    .replace('from "@/lib/media-demuxer"', `from ${JSON.stringify(mediaDemuxerUrl)}`);
  const { useRecordAudioPlayer } = await import(asModule(hookCode));

  const origWindow = globalThis.window;
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;
  let urlSeq = 0;
  URL.createObjectURL = () => `blob:iso-audio-${++urlSeq}`;
  URL.revokeObjectURL = () => {};
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
  };

  try {
    const audioEl = {
      currentTime: 0,
      duration: 30,
      playbackRate: 1,
      paused: false,
      readyState: 2,
      play: async () => {},
      pause: () => {},
    };
    const audioRef = { current: audioEl };
    const segments = Array.from({ length: 12 }, (_, i) => ({
      id: `seg-${i}`,
      classroom_id: "cls-iso",
      seq: i,
      offset_ms: i * 5_000,
      english: `Segment ${i}`,
      chinese: `片段 ${i}`,
      created_at: i,
    }));

    const useRenderPlayer = () => {
      stateCursor = 0;
      refCursor = 0;
      memoCursor = 0;
      effectCursor = 0;
      return useRecordAudioPlayer({
        audioRef,
        classroomId: "cls-iso",
        classroomTitle: "Isolation Test",
        segments,
      });
    };

    let player = useRenderPlayer();
    // Run load effect
    for (const eff of effects) {
      eff.fn();
    }
    await new Promise((r) => setTimeout(r, 10));
    player = useRenderPlayer();

    assert.equal(player.hasAudio, true);
    assert.equal(player.playbackTimeStore.getServerSnapshot(), 0);
    assert.equal(player.playbackTimeStore.getSnapshot(), 0);

    let notifications = 0;
    const unsubscribe = player.playbackTimeStore.subscribe(() => {
      notifications += 1;
    });

    const initialHandlers = player.audioHandlers;
    const initialDismissWarning = player.dismissWarning;
    const initialStore = player.playbackTimeStore;
    const initialSeekToTimelineMs = player.seekToTimelineMs;

    // First tick at 0.25s activates seg-0
    stateChangeCount = 0;
    audioEl.currentTime = 0.25;
    player.audioHandlers.onTimeUpdate();
    assert.equal(stateChangeCount, 1);
    assert.equal(player.playbackTimeStore.getSnapshot(), 250);
    assert.equal(notifications, 1);

    player = useRenderPlayer();
    assert.equal(player.activeAudioSegmentId, "seg-0");
    assert.equal(player.audioHandlers, initialHandlers);
    assert.equal(player.dismissWarning, initialDismissWarning);
    assert.equal(player.playbackTimeStore, initialStore);
    assert.equal(player.seekToTimelineMs, initialSeekToTimelineMs);

    // 17 more 4 Hz ticks within seg-0 (0.50s .. 4.50s) must trigger ZERO React state updates
    stateChangeCount = 0;
    for (let ms = 500; ms <= 4_500; ms += 250) {
      audioEl.currentTime = ms / 1000;
      player.audioHandlers.onTimeUpdate();
    }
    assert.equal(stateChangeCount, 0);
    assert.equal(player.playbackTimeStore.getSnapshot(), 4_500);
    assert.equal(notifications, 18);

    // Crossing into seg-1 at 5.0s triggers exactly 1 state update
    audioEl.currentTime = 5.0;
    player.audioHandlers.onTimeUpdate();
    assert.equal(stateChangeCount, 1);
    assert.equal(player.playbackTimeStore.getSnapshot(), 5_000);
    player = useRenderPlayer();
    assert.equal(player.activeAudioSegmentId, "seg-1");
    assert.equal(player.audioHandlers, initialHandlers);
    assert.equal(player.dismissWarning, initialDismissWarning);

    // Seeking notifies subscribers and updates activeAudioSegmentId
    const prevNotifications = notifications;
    player.seekToTimelineMs(15_000, { autoPlay: false });
    assert.equal(notifications, prevNotifications + 1);
    assert.equal(player.playbackTimeStore.getSnapshot(), 15_000);
    player = useRenderPlayer();
    assert.equal(player.activeAudioSegmentId, "seg-3");

    // Ending session 0 advances to session 1 at 30_000ms and notifies subscribers
    const preEndedNotifications = notifications;
    player.audioHandlers.onEnded();
    assert.equal(notifications, preEndedNotifications + 1);
    assert.equal(player.playbackTimeStore.getSnapshot(), 30_000);
    player = useRenderPlayer();
    assert.equal(player.activeAudioSegmentId, "seg-6");

    // Deleting audio resets snapshot to 0 and notifies subscribers
    const preDeleteNotifications = notifications;
    await player.deleteAudio();
    assert.ok(notifications > preDeleteNotifications);
    assert.equal(player.playbackTimeStore.getSnapshot(), 0);
    player = useRenderPlayer();
    assert.equal(player.hasAudio, false);
    assert.equal(player.activeAudioSegmentId, null);

    unsubscribe();
  } finally {
    delete globalThis.__isoAudioHookHarness;
    delete globalThis.__isoAudioMemoryStore;
    delete globalThis.__isoAudioApplyDuration;
    delete globalThis.__isoAudioMaxBytes;
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
    globalThis.window = origWindow;
  }
});

test("useRecordAudioPlayer recomputes activeAudioSegmentId when visible segments regroup or clear while paused without media events", async () => {
  const { audioStore } = await loadAudioModules();
  const memoryStore = audioStore.createMemoryAudioStore();

  await memoryStore.saveMediaBlob({
    classroomId: "cls-paused-regroup",
    blob: new Blob(["session-0-bytes"], { type: "audio/mpeg" }),
    source: "import",
    fileName: "lecture.mp3",
    mimeType: "audio/mpeg",
    durationMs: 60_000,
    timelineStartMs: 0,
    append: false,
  });

  const depsEqual = (a, b) =>
    Array.isArray(a) &&
    Array.isArray(b) &&
    a.length === b.length &&
    a.every((v, i) => Object.is(v, b[i]));

  const stateValues = [];
  const refs = [];
  const memos = [];
  const effects = [];
  let stateCursor = 0;
  let refCursor = 0;
  let memoCursor = 0;
  let effectCursor = 0;
  let stateChangeCount = 0;

  const reactHarnessUrl = asModule(`
    const hooks = globalThis.__pausedRegroupHookHarness;
    export function useState(init) { return hooks.useState(init); }
    export function useRef(init) { return hooks.useRef(init); }
    export function useMemo(fn, deps) { return hooks.useMemo(fn, deps); }
    export function useCallback(fn, deps) { return hooks.useMemo(() => fn, deps); }
    export function useEffect(fn, deps) { hooks.useEffect(fn, deps); }
  `);

  globalThis.__pausedRegroupHookHarness = {
    useState(init) {
      const idx = stateCursor++;
      if (!(idx in stateValues)) {
        stateValues[idx] = typeof init === "function" ? init() : init;
      }
      const setState = (next) => {
        const nextVal =
          typeof next === "function" ? next(stateValues[idx]) : next;
        if (!Object.is(stateValues[idx], nextVal)) {
          stateValues[idx] = nextVal;
          stateChangeCount += 1;
        }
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
    useMemo(fn, deps) {
      const idx = memoCursor++;
      const prev = memos[idx];
      if (prev && depsEqual(prev.deps, deps)) {
        return prev.value;
      }
      const value = fn();
      memos[idx] = { deps, value };
      return value;
    },
    useEffect(fn, deps) {
      const idx = effectCursor++;
      const prev = effects[idx];
      effects[idx] = {
        fn,
        deps,
        prevDeps: prev?.prevDeps,
        cleanup: prev?.cleanup,
      };
    },
  };

  globalThis.__pausedRegroupMemoryStore = memoryStore;
  globalThis.__pausedRegroupApplyDuration = audioStore.applySessionDurationUpdate;
  globalThis.__pausedRegroupMaxBytes = audioStore.MAX_AUDIO_STORE_BYTES;

  const audioStoreProxyUrl = asModule(`
    export const MAX_AUDIO_STORE_BYTES = globalThis.__pausedRegroupMaxBytes;
    export const applySessionDurationUpdate = globalThis.__pausedRegroupApplyDuration;
    export function getClassroomAudioStore() {
      return globalThis.__pausedRegroupMemoryStore;
    }
  `);
  const timelineUrl = asModule(await compileTs("../lib/audio-timeline.ts"));
  const mediaDemuxerUrl = await getMediaDemuxerUrl();
  const hookCode = (await compileTs("../hooks/use-record-audio-player.ts"))
    .replace('from "react"', `from ${JSON.stringify(reactHarnessUrl)}`)
    .replace('from "@/lib/audio-store"', `from ${JSON.stringify(audioStoreProxyUrl)}`)
    .replace('from "@/lib/audio-timeline"', `from ${JSON.stringify(timelineUrl)}`)
    .replace('from "@/lib/media-demuxer"', `from ${JSON.stringify(mediaDemuxerUrl)}`);
  const { useRecordAudioPlayer: runRecordAudioPlayer } = await import(
    asModule(hookCode),
  );

  const origWindow = globalThis.window;
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;
  let urlSeq = 0;
  URL.createObjectURL = () => `blob:paused-regroup-${++urlSeq}`;
  URL.revokeObjectURL = () => {};
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
  };

  try {
    const audioEl = {
      currentTime: 0,
      duration: 60,
      playbackRate: 1,
      paused: false,
      readyState: 2,
      play: async () => {},
      pause: () => {
        audioEl.paused = true;
      },
    };
    const audioRef = { current: audioEl };

    const initialSegments = Array.from({ length: 6 }, (_, i) => ({
      id: `seg-${i}`,
      classroom_id: "cls-paused-regroup",
      seq: i,
      offset_ms: i * 5_000,
      english: `Segment ${i}`,
      chinese: `片段 ${i}`,
      created_at: i,
    }));

    const renderPlayer = (segments) => {
      stateCursor = 0;
      refCursor = 0;
      memoCursor = 0;
      effectCursor = 0;
      return runRecordAudioPlayer({
        audioRef,
        classroomId: "cls-paused-regroup",
        classroomTitle: "Paused Regroup Test",
        segments,
      });
    };

    const renderWithEffects = (segments) => {
      let result;
      for (let pass = 0; pass < 5; pass += 1) {
        const beforeStateChanges = stateChangeCount;
        result = renderPlayer(segments);
        for (const eff of effects) {
          const shouldRun =
            eff.prevDeps === undefined ||
            eff.deps === undefined ||
            !depsEqual(eff.prevDeps, eff.deps);
          if (shouldRun) {
            if (typeof eff.cleanup === "function") {
              eff.cleanup();
            }
            eff.prevDeps = eff.deps;
            eff.cleanup = eff.fn();
          }
        }
        if (stateChangeCount === beforeStateChanges) {
          break;
        }
      }
      return result;
    };

    let player = renderWithEffects(initialSegments);
    await new Promise((r) => setTimeout(r, 10));
    player = renderWithEffects(initialSegments);
    assert.equal(player.hasAudio, true);

    let notifications = 0;
    const unsubscribe = player.playbackTimeStore.subscribe(() => {
      notifications += 1;
    });

    // Play to 15 s so seg-3 is active, then pause playback
    audioEl.currentTime = 15;
    player.audioHandlers.onPlay();
    player.audioHandlers.onTimeUpdate();
    player = renderWithEffects(initialSegments);
    assert.equal(player.playing, true);
    assert.equal(player.activeAudioSegmentId, "seg-3");

    audioEl.paused = true;
    player.audioHandlers.onPause();
    player = renderWithEffects(initialSegments);
    assert.equal(player.playing, false);
    assert.equal(player.activeAudioSegmentId, "seg-3");

    // Regroup visible segments while paused so seg-3 (15 s) is merged into seg-2 (10 s)
    // No timeupdate or other media event is dispatched.
    const regroupedSegments = initialSegments
      .filter((seg) => seg.id !== "seg-3")
      .map((seg) =>
        seg.id === "seg-2"
          ? { ...seg, english: "Segment 2 + Segment 3" }
          : seg,
      );
    const notificationsBeforeRegroup = notifications;
    stateChangeCount = 0;
    player = renderWithEffects(regroupedSegments);
    assert.equal(player.activeAudioSegmentId, "seg-2");
    assert.equal(stateChangeCount, 1);
    assert.equal(notifications, notificationsBeforeRegroup);
    assert.equal(player.playbackTimeStore.getSnapshot(), 15_000);

    // Changing an unrelated segment while paused must not trigger extra React state updates
    const editedUnrelated = regroupedSegments.map((seg) =>
      seg.id === "seg-0" ? { ...seg, english: "Edited Segment 0" } : seg,
    );
    stateChangeCount = 0;
    player = renderWithEffects(editedUnrelated);
    assert.equal(player.activeAudioSegmentId, "seg-2");
    assert.equal(stateChangeCount, 0);

    // Removing all visible segments while paused clears activeAudioSegmentId without a media event
    stateChangeCount = 0;
    player = renderWithEffects([]);
    assert.equal(player.activeAudioSegmentId, null);
    assert.equal(stateChangeCount, 1);

    // Restoring visible segments while paused restores seg-2 at 15 s without a media event
    stateChangeCount = 0;
    player = renderWithEffects(regroupedSegments);
    assert.equal(player.activeAudioSegmentId, "seg-2");
    assert.equal(stateChangeCount, 1);

    // High-frequency 4 Hz ticks within seg-2 remain isolated with zero React state updates
    audioEl.paused = false;
    player.audioHandlers.onPlay();
    player = renderWithEffects(regroupedSegments);
    stateChangeCount = 0;
    const notificationsBeforeTicks = notifications;
    for (let ms = 15_250; ms <= 16_000; ms += 250) {
      audioEl.currentTime = ms / 1000;
      player.audioHandlers.onTimeUpdate();
    }
    assert.equal(stateChangeCount, 0);
    assert.equal(notifications, notificationsBeforeTicks + 4);
    assert.equal(player.playbackTimeStore.getSnapshot(), 16_000);

    unsubscribe();
  } finally {
    for (const eff of effects) {
      if (typeof eff?.cleanup === "function") {
        eff.cleanup();
      }
    }
    delete globalThis.__pausedRegroupHookHarness;
    delete globalThis.__pausedRegroupMemoryStore;
    delete globalThis.__pausedRegroupApplyDuration;
    delete globalThis.__pausedRegroupMaxBytes;
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
    globalThis.window = origWindow;
  }
});

test("RecordAudioPlayer subscribes via playbackTimeStore with SSR-safe server snapshot", async () => {
  const React = require("react");
  const { renderToStaticMarkup } = require("react-dom/server");

  const reactUrl = asModule(`
    import { createRequire } from "node:module";
    const React = createRequire(${JSON.stringify(import.meta.url)})("react");
    export default React;
    export const { Fragment, useState, useRef, useMemo, useCallback, useEffect, useLayoutEffect, useSyncExternalStore, memo } = React;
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

  let serverSnapshotCalls = 0;
  const store = {
    subscribe: () => () => {},
    getSnapshot: () => 42_000,
    getServerSnapshot: () => {
      serverSnapshotCalls += 1;
      return 0;
    },
  };

  const ssrHtml = renderToStaticMarkup(
    React.createElement(RecordAudioPlayer, {
      playing: true,
      playbackTimeStore: store,
      durationMs: 125_000,
      playbackRate: 1,
      onTogglePlay() {},
      onSeekMs() {},
      onSkipSeconds() {},
      onCycleSpeed() {},
      onDownload() {},
      onDelete() {},
    }),
  );
  assert.ok(serverSnapshotCalls >= 1);
  assert.match(ssrHtml, /aria-label="当前播放时间">00:00</);
  assert.match(ssrHtml, /aria-label="音频总时长">02:05</);
});

test("useSegmentEditor returns a stable controller object reference when edit state is unchanged", async () => {
  const depsEqual = (a, b) =>
    Array.isArray(a) &&
    Array.isArray(b) &&
    a.length === b.length &&
    a.every((v, i) => Object.is(v, b[i]));

  const stateValues = [];
  const refs = [];
  const memos = [];
  let stateCursor = 0;
  let refCursor = 0;
  let memoCursor = 0;

  const reactHarnessUrl = asModule(`
    const hooks = globalThis.__segEditorStableHarness;
    export function useState(init) { return hooks.useState(init); }
    export function useRef(init) { return hooks.useRef(init); }
    export function useMemo(fn, deps) { return hooks.useMemo(fn, deps); }
    export function useCallback(fn, deps) { return hooks.useMemo(() => fn, deps); }
    export function useEffect() {}
  `);

  globalThis.__segEditorStableHarness = {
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
    useMemo(fn, deps) {
      const idx = memoCursor++;
      const prev = memos[idx];
      if (prev && depsEqual(prev.deps, deps)) {
        return prev.value;
      }
      const value = fn();
      memos[idx] = { deps, value };
      return value;
    },
  };

  const clientStubUrl = asModule(`
    export function toRecoveryError(err, fallback = "error") {
      return { message: err?.message ?? fallback };
    }
  `);
  const typesUrl = asModule(await compileTs("../lib/classroom-types.ts"));
  const segmentEditStubUrl = asModule(`
    export const SEGMENT_CHINESE_MAX_LENGTH = 4000;
    export const SEGMENT_ENGLISH_MAX_LENGTH = 4000;
    export async function patchSegment() { throw new Error("unused"); }
    export async function requestSegmentRetranslation() { throw new Error("unused"); }
    export function resolveNextEditableTarget() { return null; }
  `);
  const editorUrl = asModule(
    await compileTs("../hooks/use-segment-editor.ts", [
      ['from "react"', `from ${JSON.stringify(reactHarnessUrl)}`],
      ['from "@/lib/classroom-client"', `from ${JSON.stringify(clientStubUrl)}`],
      ['from "@/lib/classroom-types"', `from ${JSON.stringify(typesUrl)}`],
      ['from "@/lib/segment-edit"', `from ${JSON.stringify(segmentEditStubUrl)}`],
    ]),
  );
  const { useSegmentEditor } = await import(editorUrl);

  try {
    const stableOptions = {
      classroomId: "cls-1",
      visibleSegments: [],
      showTranslation: true,
      enabled: true,
      settings: {
        deepseekKey: "",
        translationKeys: [],
        translationUrl: "",
        translationProtocol: "deepseek",
        translationModel: "text",
        translationThinking: false,
        translationThinkingControl: false,
      },
      onApplyOptimistic: () => () => {},
      onCommitSuccess: () => {},
      onRefreshOnConflict: async () => null,
    };

    const useRenderEditor = () => {
      stateCursor = 0;
      refCursor = 0;
      memoCursor = 0;
      return useSegmentEditor(stableOptions);
    };

    const first = useRenderEditor();
    const second = useRenderEditor();
    assert.equal(second, first);
  } finally {
    delete globalThis.__segEditorStableHarness;
  }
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
  const mediaDemuxerUrl = await getMediaDemuxerUrl();
  const hookCode = (await compileTs("../hooks/use-record-audio-player.ts"))
    .replace('from "react"', `from ${JSON.stringify(reactHarnessUrl)}`)
    .replace('from "@/lib/audio-store"', `from ${JSON.stringify(audioStoreProxyUrl)}`)
    .replace('from "@/lib/audio-timeline"', `from ${JSON.stringify(timelineUrl)}`)
    .replace('from "@/lib/media-demuxer"', `from ${JSON.stringify(mediaDemuxerUrl)}`);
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
  const mediaDemuxerUrl = await getMediaDemuxerUrl();
  const hookCode = (await compileTs("../hooks/use-record-audio-player.ts"))
    .replace('from "react"', `from ${JSON.stringify(reactHarnessUrl)}`)
    .replace('from "@/lib/audio-store"', `from ${JSON.stringify(audioStoreProxyUrl)}`)
    .replace('from "@/lib/audio-timeline"', `from ${JSON.stringify(timelineUrl)}`)
    .replace('from "@/lib/media-demuxer"', `from ${JSON.stringify(mediaDemuxerUrl)}`);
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
    let loadCallCount = 0;
    const audioEl = {
      currentTime: 0,
      duration: 60,
      playbackRate: 1,
      paused: true,
      readyState: 2,
      error: null,
      load() {
        loadCallCount += 1;
        this.error = null;
        this.currentTime = 0;
      },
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
    const playCallsBeforeNotAllowedRetry = playCallCount;
    player.retryPlay();
    await new Promise((r) => setTimeout(r, 10));
    player = useRenderPlayer();
    assert.equal(loadCallCount, 0);
    assert.equal(playCallCount, playCallsBeforeNotAllowedRetry + 1);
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

    // Fatal MEDIA_ERR_DECODE must not reload or play on retryPlay
    const playsBeforeFatalRetry = playCallCount;
    const loadsBeforeFatalRetry = loadCallCount;
    player.retryPlay();
    assert.equal(playCallCount, playsBeforeFatalRetry);
    assert.equal(loadCallCount, loadsBeforeFatalRetry);

    // 5. retryPlay after MEDIA_ERR_NETWORK reloads <audio>, restores saved offset on loadedmetadata, and resumes play
    nextPlayError = null;
    audioEl.currentTime = 24.5;
    player.audioHandlers.onTimeUpdate();
    audioEl.error = { code: 2 }; // MEDIA_ERR_NETWORK
    player.audioHandlers.onError();
    audioEl.currentTime = 0; // simulate errored element resetting currentTime
    player = useRenderPlayer();
    assert.equal(player.playbackError?.kind, "network_error");
    assert.equal(player.playbackError?.recovery, "retry");
    assert.equal(player.playbackError?.fatal, false);

    const playsBeforeNetworkRetry = playCallCount;
    const loadsBeforeNetworkRetry = loadCallCount;
    player.retryPlay();
    player = useRenderPlayer();
    assert.equal(loadCallCount, loadsBeforeNetworkRetry + 1);
    assert.equal(audioEl.error, null);
    assert.equal(playCallCount, playsBeforeNetworkRetry);
    assert.equal(player.playbackError, null);
    assert.equal(player.warning, null);

    player.audioHandlers.onLoadedMetadata();
    await new Promise((r) => setTimeout(r, 10));
    player = useRenderPlayer();
    assert.equal(audioEl.currentTime, 24.5);
    assert.equal(playCallCount, playsBeforeNetworkRetry + 1);
    assert.equal(player.playbackError, null);
    assert.equal(player.warning, null);

    // Subsequent onCanPlay after loadedmetadata already consumed pendingSeek must not double-play
    player.audioHandlers.onCanPlay();
    assert.equal(playCallCount, playsBeforeNetworkRetry + 1);

    // 6. retryPlay after MEDIA_ERR_ABORTED reloads <audio>, restores saved offset on canplay, and resumes play
    audioEl.currentTime = 37.25;
    player.audioHandlers.onTimeUpdate();
    audioEl.error = { code: 1 }; // MEDIA_ERR_ABORTED
    player.audioHandlers.onError();
    audioEl.currentTime = 0;
    player = useRenderPlayer();
    assert.equal(player.playbackError?.kind, "playback_failed");
    assert.equal(player.playbackError?.recovery, "retry");
    assert.equal(player.playbackError?.fatal, false);

    const playsBeforeAbortedRetry = playCallCount;
    const loadsBeforeAbortedRetry = loadCallCount;
    player.retryPlay();
    player = useRenderPlayer();
    assert.equal(loadCallCount, loadsBeforeAbortedRetry + 1);
    assert.equal(audioEl.error, null);
    assert.equal(playCallCount, playsBeforeAbortedRetry);
    assert.equal(player.playbackError, null);
    assert.equal(player.warning, null);

    player.audioHandlers.onCanPlay();
    await new Promise((r) => setTimeout(r, 10));
    player = useRenderPlayer();
    assert.equal(audioEl.currentTime, 37.25);
    assert.equal(playCallCount, playsBeforeAbortedRetry + 1);
    assert.equal(player.playbackError, null);
    assert.equal(player.warning, null);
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
    export const { Fragment, useState, useRef, useMemo, useCallback, useEffect, useLayoutEffect, useSyncExternalStore, memo } = React;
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
  assert.match(fatalHtml, /class="record-audio-slider"[^>]*disabled=""/);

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
    export function memo(fn) { return fn; }
    export function useState(init) { return hooks.useState(init); }
    export function useRef(init) { return hooks.useRef(init); }
    export function useSyncExternalStore(_sub, getSnap) { return getSnap(); }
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
  const mediaDemuxerUrl = await getMediaDemuxerUrl();
  const hookCode = (await compileTs("../hooks/use-record-audio-player.ts"))
    .replace('from "react"', `from ${JSON.stringify(reactHarnessUrl)}`)
    .replace('from "@/lib/audio-store"', `from ${JSON.stringify(audioStoreProxyUrl)}`)
    .replace('from "@/lib/audio-timeline"', `from ${JSON.stringify(timelineUrl)}`)
    .replace('from "@/lib/media-demuxer"', `from ${JSON.stringify(mediaDemuxerUrl)}`);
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
  const revokedUrls = [];
  let cleanupLoadCalls = 0;

  URL.createObjectURL = () => `blob:webm-fallback-${++urlSeq}`;
  URL.revokeObjectURL = (revoked) => {
    revokedUrls.push(revoked);
  };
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
        buffered:
          scenario === "infinity_seek_timeout_partial_buffer"
            ? { length: 1, end: () => 15 }
            : { length: 0, end: () => 0 },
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
            } else if (
              scenario === "infinity_seek_timeout_partial_buffer" ||
              scenario === "infinity_seek_timeout_empty_buffer"
            ) {
              // Seek never settles within seekBudgetMs -> triggers timeout fallback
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
        load() {
          cleanupLoadCalls += 1;
        },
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

    // 7b. Oversized (> 16 MiB) unindexed WebM/Opus blobs resolve full container duration
    //     via bounded-slice demuxer even when seeked times out with partial (15s) or empty buffered ranges.
    const concatBytes = (...parts) => {
      const total = parts.reduce((sum, p) => sum + p.length, 0);
      const out = new Uint8Array(total);
      let off = 0;
      for (const p of parts) {
        out.set(p, off);
        off += p.length;
      }
      return out;
    };
    const encodeEbmlSize = (value) => {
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
        0x10 | Math.floor(value / 0x1000000),
        (value >>> 16) & 0xff,
        (value >>> 8) & 0xff,
        value & 0xff,
      ]);
    };
    const ebmlElem = (idBytes, payload) =>
      concatBytes(new Uint8Array(idBytes), encodeEbmlSize(payload.length), payload);
    const encodeUint = (n) => {
      const bytes = [];
      let v = n;
      do {
        bytes.unshift(v & 0xff);
        v = Math.floor(v / 256);
      } while (v > 0);
      return new Uint8Array(bytes);
    };
    const makeCluster = (timestampMs, opusTocByte = 0xf8) => {
      // SimpleBlock: track 1 (0x81), relative timecode 0 (0x00, 0x00), flags 0x80 (keyframe, no lacing), 20ms Opus payload
      const simpleBlockPayload = new Uint8Array([
        0x81, 0x00, 0x00, 0x80, opusTocByte, 0x11, 0x22, 0x33,
      ]);
      const clusterBody = concatBytes(
        ebmlElem([0xe7], encodeUint(timestampMs)),
        ebmlElem([0xa3], simpleBlockPayload),
      );
      return ebmlElem([0x1f, 0x43, 0xb6, 0x75], clusterBody);
    };
    const makeLargeVirtualWebm = ({
      voidBytes = 28 * 1024 * 1024,
      includeClusters = true,
      corruptTail = false,
      stallSlice = false,
    } = {}) => {
      const ebmlHeader = ebmlElem([0x1a, 0x45, 0xdf, 0xa3], new Uint8Array([0x42, 0x86, 0x81, 0x01]));
      const segmentHeader = new Uint8Array([
        0x18, 0x53, 0x80, 0x67, // Segment ID
        0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, // Unknown size
      ]);
      // Info with TimestampScale = 1_000_000 ns (1 ms) and NO Duration element
      const infoElem = ebmlElem(
        [0x15, 0x49, 0xa9, 0x66],
        ebmlElem([0x2a, 0xd7, 0xb1], new Uint8Array([0x0f, 0x42, 0x40])),
      );
      const codecIdBytes = new TextEncoder().encode("A_OPUS");
      const trackEntry = ebmlElem(
        [0xae],
        concatBytes(
          ebmlElem([0xd7], new Uint8Array([1])), // TrackNumber = 1
          ebmlElem([0x83], new Uint8Array([2])), // TrackType = audio (2)
          ebmlElem([0x86], codecIdBytes), // CodecID = A_OPUS
          ebmlElem([0xe1], ebmlElem([0x9f], new Uint8Array([1]))), // Channels = 1
        ),
      );
      const tracksElem = ebmlElem([0x16, 0x54, 0xae, 0x6b], trackEntry);
      const firstCluster = includeClusters ? makeCluster(0) : new Uint8Array(0);
      const voidHeader = concatBytes(
        new Uint8Array([0xec]), // EBML Void element
        encodeEbmlSize(voidBytes),
      );
      const prefix = concatBytes(
        ebmlHeader,
        segmentHeader,
        infoElem,
        tracksElem,
        firstCluster,
        voidHeader,
      );
      const tail = corruptTail
        ? new Uint8Array([0x1f, 0x43, 0xb6, 0x75, 0x85, 0xa3, 0x88, 0x81]) // truncated SimpleBlock
        : includeClusters
          ? makeCluster(7_199_980) // + 20ms Opus frame = 7_200_000 ms (2 hours)
          : new Uint8Array(0);
      const voidStart = prefix.length;
      const voidEnd = voidStart + voidBytes;
      const totalSize = voidEnd + tail.length;
      let maxSliceBytes = 0;

      const blob = {
        name: "two-hour-lecture.webm",
        size: totalSize,
        type: "audio/webm;codecs=opus",
        slice(start = 0, end = totalSize) {
          const s = Math.max(0, Math.min(totalSize, start));
          const e = Math.max(s, Math.min(totalSize, end));
          maxSliceBytes = Math.max(maxSliceBytes, e - s);
          if (stallSlice && s > 16) {
            return {
              arrayBuffer() {
                return new Promise(() => {});
              },
            };
          }
          const out = new Uint8Array(e - s);
          // Copy overlap with prefix
          if (s < voidStart) {
            const copyEnd = Math.min(e, voidStart);
            out.set(prefix.subarray(s, copyEnd), 0);
          }
          // Overlap with void [voidStart, voidEnd) remains zero-filled
          // Copy overlap with tail
          if (e > voidEnd && tail.length > 0) {
            const tailReadStart = Math.max(0, s - voidEnd);
            const tailReadEnd = Math.min(tail.length, e - voidEnd);
            const destOffset = Math.max(0, voidEnd - s);
            out.set(tail.subarray(tailReadStart, tailReadEnd), destOffset);
          }
          return new Blob([out], { type: "audio/webm;codecs=opus" });
        },
        async arrayBuffer() {
          throw new Error("should not call full arrayBuffer() on >16 MiB blob");
        },
      };
      return { blob, getMaxSliceBytes: () => maxSliceBytes };
    };

    // Partial 15s buffered range on seek timeout must NOT return 15_000 ms; must stream-probe full 2h duration
    scenario = "infinity_seek_timeout_partial_buffer";
    const partialBufWebm = makeLargeVirtualWebm();
    const decodeCallsBeforePartial = decodeCalls;
    const revokedBeforePartial = revokedUrls.length;
    const cleanupBeforePartial = cleanupLoadCalls;
    assert.deepEqual(
      await measureMediaBlobDurationMs(partialBufWebm.blob, 200),
      { status: "ok", durationMs: 7_200_000 },
    );
    assert.equal(decodeCalls, decodeCallsBeforePartial);
    assert.ok(partialBufWebm.getMaxSliceBytes() > 0);
    assert.ok(partialBufWebm.getMaxSliceBytes() <= 256 * 1024);
    assert.equal(revokedUrls.length, revokedBeforePartial + 1);
    assert.equal(cleanupLoadCalls, cleanupBeforePartial + 1);

    // Empty buffered range with valid clusters resolves full 2h duration
    scenario = "infinity_seek_timeout_empty_buffer";
    const emptyBufWebm = makeLargeVirtualWebm();
    const decodeCallsBeforeEmpty = decodeCalls;
    assert.deepEqual(
      await measureMediaBlobDurationMs(emptyBufWebm.blob, 200),
      { status: "ok", durationMs: 7_200_000 },
    );
    assert.equal(decodeCalls, decodeCallsBeforeEmpty);
    assert.ok(emptyBufWebm.getMaxSliceBytes() <= 256 * 1024);

    // Empty buffered range with 0 audio clusters returns unknown_duration and skips decodeAudioData
    const zeroPacketWebm = makeLargeVirtualWebm({ includeClusters: false });
    assert.deepEqual(
      await measureMediaBlobDurationMs(zeroPacketWebm.blob, 200),
      { status: "unknown_duration" },
    );
    assert.equal(decodeCalls, decodeCallsBeforeEmpty);

    // Empty buffered range with truncated/corrupt cluster returns unknown_duration and skips decodeAudioData
    const corruptLargeWebm = makeLargeVirtualWebm({
      includeClusters: false,
      corruptTail: true,
    });
    assert.deepEqual(
      await measureMediaBlobDurationMs(corruptLargeWebm.blob, 200),
      { status: "unknown_duration" },
    );
    assert.equal(decodeCalls, decodeCallsBeforeEmpty);

    // Timeout during streaming demuxer scan aborts cleanly and cleans up <audio> + object URL
    const slowLargeWebm = makeLargeVirtualWebm({ stallSlice: true });
    const revokedBeforeTimeout = revokedUrls.length;
    const cleanupBeforeTimeout = cleanupLoadCalls;
    assert.deepEqual(
      await measureMediaBlobDurationMs(slowLargeWebm.blob, 60),
      { status: "timeout" },
    );
    assert.equal(revokedUrls.length, revokedBeforeTimeout + 1);
    assert.equal(cleanupLoadCalls, cleanupBeforeTimeout + 1);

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

test("atomic live session allocation recovers from transient IndexedDB and getAudioMetadata failures without WebM header corruption", async () => {
  const { audioStore, recorder, timeline } = await loadAudioModules();

  const EBML_MAGIC = [0x1a, 0x45, 0xdf, 0xa3];
  const makeWebmBlob = (tag) => {
    const payload = Buffer.from(tag, "utf8");
    const bytes = new Uint8Array(EBML_MAGIC.length + payload.length);
    bytes.set(EBML_MAGIC, 0);
    bytes.set(payload, EBML_MAGIC.length);
    return new Blob([bytes], { type: "audio/webm;codecs=opus" });
  };
  const countEbmlHeaders = async (blob) => {
    const buf = new Uint8Array(await blob.arrayBuffer());
    let count = 0;
    for (let i = 0; i <= buf.length - EBML_MAGIC.length; i += 1) {
      if (
        buf[i] === EBML_MAGIC[0] &&
        buf[i + 1] === EBML_MAGIC[1] &&
        buf[i + 2] === EBML_MAGIC[2] &&
        buf[i + 3] === EBML_MAGIC[3]
      ) {
        count += 1;
      }
    }
    return count;
  };

  class DeterministicWebmRecorder {
    static isTypeSupported(mime) {
      return mime === "audio/webm;codecs=opus";
    }
    constructor(stream, options) {
      this.stream = stream;
      this.mimeType = options?.mimeType || "audio/webm;codecs=opus";
      this.state = "inactive";
      this.ondataavailable = null;
      this.onstop = null;
      this.onerror = null;
    }
    start() {
      this.state = "recording";
    }
    stop() {
      this.state = "inactive";
      this.ondataavailable?.({ data: makeWebmBlob(this.stream.id) });
      this.onstop?.();
    }
  }

  // 1. IndexedDB store (createClassroomAudioStore): transient IDB open error on resume
  const fakeIdb = createPersistentFakeIndexedDB();
  const idbStore = audioStore.createClassroomAudioStore({
    indexedDB: fakeIdb.factory,
    dbName: "lectureflow-atomic-resume-idb",
  });
  const classroomId = "cls-repro-idb";
  let wallMs = 1_000;
  const warningsIdb = [];

  const rec0 = new recorder.LiveAudioRecorder({
    classroomId,
    store: idbStore,
    recorderCtor: DeterministicWebmRecorder,
    retryDelayMs: 5,
    now: () => wallMs,
    onWarning: (msg) => warningsIdb.push(msg),
  });
  await rec0.attachStream({ id: "session-0-webm" }, 0);
  wallMs = 11_000;
  await rec0.stop();

  // Simulate transient IndexedDB read failure on first resume init attempt
  fakeIdb.closeLatest();
  let idbOpenCallsOnResume = 0;
  const origOpen = fakeIdb.factory.open.bind(fakeIdb.factory);
  fakeIdb.factory.open = (...args) => {
    idbOpenCallsOnResume += 1;
    if (idbOpenCallsOnResume === 1) {
      const req = {
        result: null,
        error: Object.assign(new Error("Transient IDB read error"), {
          name: "UnknownError",
        }),
        onsuccess: null,
        onerror: null,
        onupgradeneeded: null,
        onblocked: null,
      };
      queueMicrotask(() => req.onerror?.({ target: req }));
      return req;
    }
    return origOpen(...args);
  };

  wallMs = 15_000;
  const rec1 = new recorder.LiveAudioRecorder({
    classroomId,
    store: idbStore,
    recorderCtor: DeterministicWebmRecorder,
    retryDelayMs: 5,
    now: () => wallMs,
    onWarning: (msg) => warningsIdb.push(msg),
  });
  await rec1.attachStream({ id: "session-1-webm" }, 15_000);
  wallMs = 20_000;
  await rec1.stop();

  assert.equal(warningsIdb.length, 0);
  assert.ok(idbOpenCallsOnResume >= 2, "must retry transient IndexedDB init failure");
  const loadedIdb = await idbStore.getClassroomAudio(classroomId);
  assert.ok(loadedIdb);
  assert.equal(loadedIdb.sessions.length, 2);
  assert.equal(loadedIdb.meta.durationMs, 15_000);
  assert.equal(await countEbmlHeaders(loadedIdb.sessions[0].blob), 1);
  assert.equal(await countEbmlHeaders(loadedIdb.sessions[1].blob), 1);
  const posIdb = timeline.timelineMsToPlaybackPosition(
    17_000,
    loadedIdb.meta.timelineSegments,
  );
  assert.equal(posIdb.sessionIndex, 1);
  assert.equal(posIdb.sessionOffsetMs, 2_000);
  assert.equal(posIdb.virtualAudioMs, 12_000);
  idbStore.close();

  // 2. Memory store (createMemoryAudioStore): transient throwing getAudioMetadata AND swallowed-null getAudioMetadata
  for (const mode of ["throw", "swallowed-null"]) {
    const baseMem = audioStore.createMemoryAudioStore();
    const memClassroom = `cls-repro-mem-${mode}`;
    wallMs = 1_000;

    const mRec0 = new recorder.LiveAudioRecorder({
      classroomId: memClassroom,
      store: baseMem,
      recorderCtor: DeterministicWebmRecorder,
      retryDelayMs: 5,
      now: () => wallMs,
    });
    await mRec0.attachStream({ id: "mem-session-0" }, 0);
    wallMs = 11_000;
    await mRec0.stop();

    let metaAttempts = 0;
    const flakyMemStore = {
      ...baseMem,
      async getAudioMetadata(id) {
        metaAttempts += 1;
        if (metaAttempts === 1) {
          if (mode === "throw") {
            throw new Error("Transient metadata read failure");
          }
          return null;
        }
        return baseMem.getAudioMetadata(id);
      },
    };

    const memWarnings = [];
    wallMs = 15_000;
    const mRec1 = new recorder.LiveAudioRecorder({
      classroomId: memClassroom,
      store: flakyMemStore,
      recorderCtor: DeterministicWebmRecorder,
      retryDelayMs: 5,
      now: () => wallMs,
      onWarning: (msg) => memWarnings.push(msg),
    });
    await mRec1.attachStream({ id: "mem-session-1" }, 15_000);
    wallMs = 20_000;
    await mRec1.stop();

    assert.equal(memWarnings.length, 0);
    if (mode === "throw") {
      assert.equal(metaAttempts, 2, "must retry transient getAudioMetadata rejection");
    }
    const loadedMem = await baseMem.getClassroomAudio(memClassroom);
    assert.ok(loadedMem);
    assert.equal(loadedMem.sessions.length, 2);
    assert.equal(loadedMem.meta.durationMs, 15_000);
    assert.equal(await countEbmlHeaders(loadedMem.sessions[0].blob), 1);
    assert.equal(await countEbmlHeaders(loadedMem.sessions[1].blob), 1);
    const posMem = timeline.timelineMsToPlaybackPosition(
      17_000,
      loadedMem.meta.timelineSegments,
    );
    assert.equal(posMem.sessionIndex, 1);
    assert.equal(posMem.sessionOffsetMs, 2_000);
    assert.equal(posMem.virtualAudioMs, 12_000);
  }
});

test("persistent IndexedDB or metadata failures during resume fail closed with onWarning and leave Session 0 intact", async () => {
  const { audioStore, recorder } = await loadAudioModules();

  let constructedRecorders = 0;
  class CountingMediaRecorder {
    static isTypeSupported(mime) {
      return mime === "audio/webm;codecs=opus";
    }
    constructor(stream, options) {
      constructedRecorders += 1;
      this.stream = stream;
      this.mimeType = options?.mimeType || "audio/webm;codecs=opus";
      this.state = "inactive";
      this.ondataavailable = null;
      this.onstop = null;
      this.onerror = null;
    }
    start() {
      this.state = "recording";
    }
    stop() {
      this.state = "inactive";
      this.ondataavailable?.({
        data: new Blob([`chunk-${this.stream.id}`], { type: this.mimeType }),
      });
      this.onstop?.();
    }
  }

  // 1. IndexedDB store (createClassroomAudioStore)
  const fakeIdb = createPersistentFakeIndexedDB();
  const idbStore = audioStore.createClassroomAudioStore({
    indexedDB: fakeIdb.factory,
    dbName: "lectureflow-persistent-fail-idb",
  });
  let wallMs = 1_000;
  const rec0 = new recorder.LiveAudioRecorder({
    classroomId: "cls-persist-idb",
    store: idbStore,
    recorderCtor: CountingMediaRecorder,
    retryDelayMs: 5,
    now: () => wallMs,
  });
  await rec0.attachStream({ id: "s0" }, 0);
  wallMs = 11_000;
  await rec0.stop();
  assert.equal(constructedRecorders, 1);

  // Inject persistent IndexedDB failure on resume
  fakeIdb.closeLatest();
  fakeIdb.setOpenAsyncError(new Error("IndexedDB locked permanently"));

  const idbWarnings = [];
  wallMs = 15_000;
  const rec1 = new recorder.LiveAudioRecorder({
    classroomId: "cls-persist-idb",
    store: idbStore,
    recorderCtor: CountingMediaRecorder,
    retryDelayMs: 5,
    now: () => wallMs,
    onWarning: (msg) => idbWarnings.push(msg),
  });
  await rec1.attachStream({ id: "s1-should-not-record" }, 15_000);
  await rec1.stop();

  assert.equal(idbWarnings.length, 1);
  assert.match(idbWarnings[0], /IndexedDB locked permanently/);
  assert.equal(
    constructedRecorders,
    1,
    "must fail closed without creating MediaRecorder when init fails persistently",
  );

  // Restore IndexedDB and verify Session 0 is completely intact
  fakeIdb.setOpenOk();
  const intactIdb = await idbStore.getClassroomAudio("cls-persist-idb");
  assert.ok(intactIdb);
  assert.equal(intactIdb.sessions.length, 1);
  assert.equal(intactIdb.meta.durationMs, 10_000);
  assert.equal(await intactIdb.sessions[0].blob.text(), "chunk-s0");
  idbStore.close();

  // 2. Memory store (createMemoryAudioStore)
  constructedRecorders = 0;
  const baseMem = audioStore.createMemoryAudioStore();
  wallMs = 1_000;
  const mRec0 = new recorder.LiveAudioRecorder({
    classroomId: "cls-persist-mem",
    store: baseMem,
    recorderCtor: CountingMediaRecorder,
    retryDelayMs: 5,
    now: () => wallMs,
  });
  await mRec0.attachStream({ id: "mem-s0" }, 0);
  wallMs = 11_000;
  await mRec0.stop();
  assert.equal(constructedRecorders, 1);

  let memReadAttempts = 0;
  const brokenMemStore = {
    ...baseMem,
    async getAudioMetadata() {
      memReadAttempts += 1;
      throw new Error("Persistent storage read failure");
    },
  };
  const memWarnings = [];
  wallMs = 15_000;
  const mRec1 = new recorder.LiveAudioRecorder({
    classroomId: "cls-persist-mem",
    store: brokenMemStore,
    recorderCtor: CountingMediaRecorder,
    retryDelayMs: 5,
    now: () => wallMs,
    onWarning: (msg) => memWarnings.push(msg),
  });
  await mRec1.attachStream({ id: "mem-s1-should-not-record" }, 15_000);
  await mRec1.stop();

  assert.equal(memReadAttempts, recorder.MAX_INIT_READ_ATTEMPTS);
  assert.equal(memWarnings.length, 1);
  assert.match(memWarnings[0], /Persistent storage read failure/);
  assert.equal(constructedRecorders, 1);

  const intactMem = await baseMem.getClassroomAudio("cls-persist-mem");
  assert.ok(intactMem);
  assert.equal(intactMem.sessions.length, 1);
  assert.equal(intactMem.meta.durationMs, 10_000);
  assert.equal(await intactMem.sessions[0].blob.text(), "chunk-mem-s0");
});

test("both createClassroomAudioStore and createMemoryAudioStore enforce strict metadata reads and reject colliding or stale live session writes", async () => {
  const { audioStore } = await loadAudioModules();

  const makeStores = () => {
    const fakeIdb = createPersistentFakeIndexedDB();
    return [
      {
        label: "IndexedDB store",
        store: audioStore.createClassroomAudioStore({
          indexedDB: fakeIdb.factory,
          dbName: "lectureflow-collision-idb",
        }),
        failReads: () => {
          fakeIdb.closeLatest();
          fakeIdb.setOpenAsyncError(new Error("IDB read failure"));
        },
        restoreReads: () => fakeIdb.setOpenOk(),
      },
      {
        label: "Memory store",
        store: audioStore.createMemoryAudioStore(),
        failReads: null,
        restoreReads: null,
      },
    ];
  };

  for (const { label, store, failReads, restoreReads } of makeStores()) {
    const classroomId = `cls-collision-${label}`;

    // Empty classroom strict read returns { ok: true, meta: null }
    const emptyRead = await store.readAudioMetadata(classroomId);
    assert.deepEqual(emptyRead, { ok: true, meta: null }, label);

    // Open session 0 with store-issued handle and write chunk 0
    const handle0 = store.openLiveSession(classroomId);
    const w0 = await store.appendLiveChunk({
      classroomId,
      sessionToken: handle0.sessionToken,
      blob: new Blob(["session-0-chunk"], { type: "audio/webm" }),
      mimeType: "audio/webm",
      timelineStartMs: 0,
      timelineEndMs: 10_000,
      audioStartMs: 0,
      durationMs: 10_000,
    });
    assert.equal(w0.ok, true, label);
    assert.equal(w0.sessionIndex, 0, label);
    assert.equal(w0.audioStartMs, 0, label);

    // Unknown token is rejected with conflict
    const unknownRes = await store.appendLiveChunk({
      classroomId,
      sessionToken: "forged-token",
      blob: new Blob(["bad"], { type: "audio/webm" }),
      mimeType: "audio/webm",
      timelineStartMs: 15_000,
      timelineEndMs: 20_000,
      audioStartMs: 0,
      durationMs: 5_000,
    });
    assert.equal(unknownRes.ok, false, label);
    assert.equal(unknownRes.reason, "conflict", label);

    // Wrong classroomId for valid token is rejected with conflict
    const wrongClassRes = await store.appendLiveChunk({
      classroomId: "other-classroom",
      sessionToken: handle0.sessionToken,
      blob: new Blob(["bad"], { type: "audio/webm" }),
      mimeType: "audio/webm",
      timelineStartMs: 10_000,
      timelineEndMs: 12_000,
      audioStartMs: 10_000,
      durationMs: 2_000,
    });
    assert.equal(wrongClassRes.ok, false, label);
    assert.equal(wrongClassRes.reason, "conflict", label);

    // Untokened colliding write targeting sessionIndex 0 is rejected
    const untokenedCollision = await store.appendLiveChunk({
      classroomId,
      sessionIndex: 0,
      blob: new Blob(["colliding-s0"], { type: "audio/webm" }),
      mimeType: "audio/webm",
      timelineStartMs: 15_000,
      timelineEndMs: 20_000,
      audioStartMs: 0,
      durationMs: 5_000,
    });
    assert.equal(untokenedCollision.ok, false, label);
    assert.equal(untokenedCollision.reason, "conflict", label);

    // Close handle0, then stale write on handle0 is rejected
    store.closeLiveSession(handle0);
    const closedRes = await store.appendLiveChunk({
      classroomId,
      sessionToken: handle0.sessionToken,
      blob: new Blob(["late-s0"], { type: "audio/webm" }),
      mimeType: "audio/webm",
      timelineStartMs: 0,
      timelineEndMs: 12_000,
      audioStartMs: 0,
      durationMs: 12_000,
    });
    assert.equal(closedRes.ok, false, label);
    assert.equal(closedRes.reason, "conflict", label);

    // Open handle1 -> atomically allocates sessionIndex 1 and audioStartMs 10000
    const handle1 = store.openLiveSession(classroomId);
    const w1 = await store.appendLiveChunk({
      classroomId,
      sessionToken: handle1.sessionToken,
      blob: new Blob(["session-1-chunk"], { type: "audio/webm" }),
      mimeType: "audio/webm",
      timelineStartMs: 15_000,
      timelineEndMs: 20_000,
      audioStartMs: 0, // Even if caller passed 0, store shifts atomically to 10_000
      durationMs: 5_000,
    });
    assert.equal(w1.ok, true, label);
    assert.equal(w1.sessionIndex, 1, label);
    assert.equal(w1.audioStartMs, 10_000, label);
    store.closeLiveSession(handle1);

    // Also test untokened colliding reset on a classroom seeded without tokens
    const rawClassroom = `cls-raw-collision-${label}`;
    const rawSeed = await store.appendLiveChunk({
      classroomId: rawClassroom,
      sessionIndex: 0,
      blob: new Blob(["raw-s0"], { type: "audio/webm" }),
      mimeType: "audio/webm",
      timelineStartMs: 0,
      timelineEndMs: 10_000,
      audioStartMs: 0,
      durationMs: 10_000,
    });
    assert.equal(rawSeed.ok, true, label);
    const rawCollide = await store.appendLiveChunk({
      classroomId: rawClassroom,
      sessionIndex: 0,
      blob: new Blob(["raw-collide"], { type: "audio/webm" }),
      mimeType: "audio/webm",
      timelineStartMs: 15_000,
      timelineEndMs: 20_000,
      audioStartMs: 0,
      durationMs: 5_000,
    });
    assert.equal(rawCollide.ok, false, label);
    assert.equal(rawCollide.reason, "conflict", label);

    // Strict read distinguishes error from empty while getAudioMetadata stays safe (returns null)
    if (failReads && restoreReads) {
      failReads();
      const errRead = await store.readAudioMetadata(classroomId);
      assert.equal(errRead.ok, false, label);
      assert.equal(errRead.reason, "error", label);
      assert.equal(await store.getAudioMetadata(classroomId), null, label);
      restoreReads();
    }

    const loaded = await store.getClassroomAudio(classroomId);
    assert.ok(loaded, label);
    assert.equal(loaded.sessions.length, 2, label);
    assert.equal(loaded.meta.durationMs, 15_000, label);
    assert.equal(await loaded.sessions[0].blob.text(), "session-0-chunk", label);
    assert.equal(await loaded.sessions[1].blob.text(), "session-1-chunk", label);
    store.close();
  }
});

test("mid-session pause() and resume() with classroom timeline jump appends cleanly to the same store-allocated session", async () => {
  const { audioStore, recorder, timeline } = await loadAudioModules();

  const instances = [];
  class PausableMediaRecorder {
    static isTypeSupported(mime) {
      return mime === "audio/webm;codecs=opus";
    }
    constructor(stream, options) {
      this.stream = stream;
      this.mimeType = options?.mimeType || "audio/webm;codecs=opus";
      this.state = "inactive";
      this.ondataavailable = null;
      this.onstop = null;
      this.onerror = null;
      instances.push(this);
    }
    start() {
      this.state = "recording";
    }
    pause() {
      this.state = "paused";
    }
    resume() {
      this.state = "recording";
    }
    emitChunk(label) {
      this.ondataavailable?.({
        data: new Blob([label], { type: this.mimeType }),
      });
    }
    stop() {
      this.state = "inactive";
      this.ondataavailable?.({
        data: new Blob(["|tail"], { type: this.mimeType }),
      });
      this.onstop?.();
    }
  }

  const fakeIdb = createPersistentFakeIndexedDB();
  const stores = [
    audioStore.createClassroomAudioStore({
      indexedDB: fakeIdb.factory,
      dbName: "lectureflow-mid-pause-idb",
    }),
    audioStore.createMemoryAudioStore(),
  ];

  for (const [idx, store] of stores.entries()) {
    const classroomId = `cls-mid-pause-${idx}`;
    const warnings = [];
    let wallMs = 1_000;
    const live = new recorder.LiveAudioRecorder({
      classroomId,
      store,
      recorderCtor: PausableMediaRecorder,
      retryDelayMs: 5,
      now: () => wallMs,
      onWarning: (msg) => warnings.push(msg),
    });

    await live.attachStream({ id: `mic-${idx}` }, 0);
    const rec = instances[instances.length - 1];

    // Record 3s (timeline 0..3000), emit first chunk
    wallMs = 4_000;
    rec.emitChunk("part1");

    // Mid-session pause at 3000ms and resume with timeline jump to 10000ms
    live.pause(3_000);
    wallMs = 11_000;
    live.resume(10_000);

    // Record 4s (timeline 10000..14000), emit second chunk
    wallMs = 15_000;
    rec.emitChunk("|part2");

    // Second mid-session pause and resume with timeline jump to 20000ms
    live.pause(14_000);
    wallMs = 21_000;
    live.resume(20_000);

    // Record 2s (timeline 20000..22000) and stop
    wallMs = 23_000;
    await live.stop();

    assert.equal(warnings.length, 0);
    const loaded = await store.getClassroomAudio(classroomId);
    assert.ok(loaded);
    assert.equal(loaded.sessions.length, 1);
    assert.equal(loaded.sessions[0].sessionIndex, 0);
    assert.equal(await loaded.sessions[0].blob.text(), "part1|part2|tail");
    assert.equal(loaded.meta.durationMs, 9_000);
    assert.equal(loaded.meta.timelineSegments.length, 3);
    assert.deepEqual(
      loaded.meta.timelineSegments.map((s) => ({
        sessionIndex: s.sessionIndex,
        timelineStartMs: s.timelineStartMs,
        audioStartMs: s.audioStartMs,
        durationMs: s.durationMs,
      })),
      [
        { sessionIndex: 0, timelineStartMs: 0, audioStartMs: 0, durationMs: 3_000 },
        { sessionIndex: 0, timelineStartMs: 10_000, audioStartMs: 3_000, durationMs: 4_000 },
        { sessionIndex: 0, timelineStartMs: 20_000, audioStartMs: 7_000, durationMs: 2_000 },
      ],
    );

    const posMid = timeline.timelineMsToPlaybackPosition(
      12_000,
      loaded.meta.timelineSegments,
    );
    assert.equal(posMid.sessionIndex, 0);
    assert.equal(posMid.sessionOffsetMs, 5_000);

    const posEnd = timeline.timelineMsToPlaybackPosition(
      21_000,
      loaded.meta.timelineSegments,
    );
    assert.equal(posEnd.sessionIndex, 0);
    assert.equal(posEnd.sessionOffsetMs, 8_000);

    store.close();
  }
});

test("readAudioMetadataWithRetry and hooks/use-classroom.ts retry transient metadata errors before computing resume timeline", async () => {
  const { audioStore, timeline } = await loadAudioModules();

  const fakeIdb = createPersistentFakeIndexedDB();
  const store = audioStore.createClassroomAudioStore({
    indexedDB: fakeIdb.factory,
    dbName: "lectureflow-resume-retry-idb",
  });
  const classroomId = "cls-resume-retry";
  const handle = store.openLiveSession(classroomId);
  await store.appendLiveChunk({
    classroomId,
    sessionToken: handle.sessionToken,
    blob: new Blob(["session-0"], { type: "audio/webm" }),
    mimeType: "audio/webm",
    timelineStartMs: 0,
    timelineEndMs: 10_000,
    audioStartMs: 0,
    durationMs: 10_000,
  });
  store.closeLiveSession(handle);

  fakeIdb.closeLatest();
  let openAttempts = 0;
  const origOpen = fakeIdb.factory.open.bind(fakeIdb.factory);
  fakeIdb.factory.open = (...args) => {
    openAttempts += 1;
    if (openAttempts === 1) {
      const req = {
        result: null,
        error: new Error("Transient IDB hiccup"),
        onsuccess: null,
        onerror: null,
        onupgradeneeded: null,
        onblocked: null,
      };
      queueMicrotask(() => req.onerror?.({ target: req }));
      return req;
    }
    return origOpen(...args);
  };

  const retryResult = await audioStore.readAudioMetadataWithRetry(
    store,
    classroomId,
    { maxAttempts: 3, retryDelayMs: 5 },
  );
  assert.equal(retryResult.ok, true);
  assert.ok(retryResult.meta);
  assert.equal(
    timeline.retainedAudioTimelineEndMs(retryResult.meta.timelineSegments),
    10_000,
  );
  assert.equal(openAttempts, 2);

  // Verify AbortSignal cancels pending retry backoff promptly and clears the timer.
  const abortController = new AbortController();
  let abortedAttempts = 0;
  const failingStore = {
    async readAudioMetadata() {
      abortedAttempts += 1;
      setTimeout(() => abortController.abort(), 5);
      return { ok: false, reason: "error", message: "Transient read failure" };
    },
    async getAudioMetadata() {
      return null;
    },
  };
  const cancelStart = Date.now();
  const abortedResult = await audioStore.readAudioMetadataWithRetry(
    failingStore,
    classroomId,
    {
      maxAttempts: 3,
      retryDelayMs: 10_000,
      signal: abortController.signal,
    },
  );
  const cancelElapsedMs = Date.now() - cancelStart;
  assert.equal(abortedResult.ok, false);
  assert.equal(abortedAttempts, 1);
  assert.ok(
    cancelElapsedMs < 1_000,
    `expected abort to cancel backoff timer promptly, took ${cancelElapsedMs}ms`,
  );

  store.close();

  const source = await readFile(
    new URL("../hooks/use-classroom.ts", import.meta.url),
    "utf8",
  );
  assert.match(
    source,
    /async function readRetainedAudioTimelineEndMs\([\s\S]*?readAudioMetadataWithRetry\(/,
    "hooks/use-classroom.ts must reuse readAudioMetadataWithRetry before computing resumeBase",
  );
  assert.match(
    source,
    /const retainedAudioEndMs = !fresh\s*\?\s*await readRetainedAudioTimelineEndMs\(/,
    "hooks/use-classroom.ts start() must use readRetainedAudioTimelineEndMs on resume",
  );
});

test("LiveAudioRecorder surfaces MediaRecorder onerror/onstop warnings, drains writes once, and recovers on same-stream reattach", async () => {
  const { audioStore, recorder } = await loadAudioModules();

  const instances = [];
  class RecoverableMediaRecorder {
    static isTypeSupported(mime) {
      return mime === "audio/webm;codecs=opus";
    }
    constructor(stream, options) {
      this.stream = stream;
      this.options = options;
      this.mimeType = options?.mimeType || "audio/webm;codecs=opus";
      this.state = "inactive";
      this.ondataavailable = null;
      this.onerror = null;
      this.onstop = null;
      instances.push(this);
    }
    start() {
      this.state = "recording";
    }
    emitChunk(label) {
      this.ondataavailable?.({
        data: new Blob([label], { type: this.mimeType }),
      });
    }
    simulateFatalError() {
      this.state = "inactive";
      // W3C MediaStream Recording spec: fatal error fires onerror followed by onstop.
      this.onerror?.({ error: new Error("encoder failure") });
      this.onstop?.();
    }
    stop() {
      this.state = "inactive";
      this.ondataavailable?.({
        data: new Blob(["|tail"], { type: this.mimeType }),
      });
      this.onstop?.();
    }
  }

  const baseStore = audioStore.createMemoryAudioStore();
  let releasePendingWrite = null;
  let markFirstWriteStarted = null;
  const firstWriteStarted = new Promise((resolve) => {
    markFirstWriteStarted = resolve;
  });
  let blockFirstWrite = true;
  const closedTokens = [];
  const events = [];
  const store = {
    ...baseStore,
    openLiveSession(classroomId) {
      return baseStore.openLiveSession(classroomId);
    },
    closeLiveSession(handle) {
      closedTokens.push(handle.sessionToken);
      events.push(`close:${handle.sessionToken}`);
      baseStore.closeLiveSession(handle);
    },
    async appendLiveChunk(input) {
      if (blockFirstWrite) {
        blockFirstWrite = false;
        await new Promise((resolve) => {
          releasePendingWrite = resolve;
          markFirstWriteStarted();
        });
      }
      const res = await baseStore.appendLiveChunk(input);
      events.push(`write:${input.sessionToken ?? input.sessionIndex}`);
      return res;
    },
  };

  let wallMs = 1_000;
  const warnings = [];
  const live = new recorder.LiveAudioRecorder({
    classroomId: "cls-onerror-recover",
    store,
    recorderCtor: RecoverableMediaRecorder,
    now: () => wallMs,
    onWarning: (msg) => warnings.push(msg),
  });

  const sharedStream = { id: "mic-shared" };
  await live.attachStream(sharedStream, 0);
  assert.equal(instances.length, 1);

  // Record 6s, start an async write, then hit a fatal MediaRecorder error + onstop.
  wallMs = 7_000;
  instances[0].emitChunk("before-error");
  await firstWriteStarted;
  instances[0].simulateFatalError();

  // Warning emitted once; handle must NOT be closed before pending write finishes.
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /转写与笔记不受影响/);
  assert.equal(closedTokens.length, 0);

  // Release the in-flight write and reattach the SAME MediaStream at timeline 10s.
  releasePendingWrite();
  wallMs = 11_000;
  await live.attachStream(sharedStream, 10_000);
  assert.equal(instances.length, 2);
  assert.equal(closedTokens.length, 1);
  assert.equal(events[0].startsWith("write:"), true);
  assert.equal(events[1].startsWith("close:"), true);

  // Record 4s on the recovered session and stop intentionally.
  wallMs = 15_000;
  instances[1].emitChunk("after-recover");
  await live.stop();

  assert.equal(warnings.length, 1);
  assert.equal(closedTokens.length, 2);
  assert.notEqual(closedTokens[0], closedTokens[1]);

  const loaded = await baseStore.getClassroomAudio("cls-onerror-recover");
  assert.ok(loaded);
  assert.equal(loaded.sessions.length, 2);
  assert.equal(await loaded.sessions[0].blob.text(), "before-error");
  assert.equal(await loaded.sessions[1].blob.text(), "after-recover|tail");
  assert.equal(loaded.meta.timelineSegments.length, 2);
  // audioBaseMs must advance once (6000ms), not double-advance from paired onerror + onstop.
  assert.equal(loaded.meta.timelineSegments[0].durationMs, 6_000);
  assert.equal(loaded.meta.timelineSegments[1].timelineStartMs, 10_000);
  assert.equal(loaded.meta.timelineSegments[1].audioStartMs, 6_000);
  assert.equal(loaded.meta.timelineSegments[1].durationMs, 4_000);
});

test("LiveAudioRecorder recovers from unexpected onstop, inactive recorder state, transient start() throw, and constructor throw without affecting intentional stop()", async () => {
  const { audioStore, recorder } = await loadAudioModules();

  // 1. Unexpected onstop without onerror + silent inactive state reattach
  {
    const instances = [];
    class StoppableMediaRecorder {
      static isTypeSupported(mime) {
        return mime === "audio/webm";
      }
      constructor(stream, options) {
        this.stream = stream;
        this.mimeType = options?.mimeType || "audio/webm";
        this.state = "inactive";
        this.ondataavailable = null;
        this.onerror = null;
        this.onstop = null;
        instances.push(this);
      }
      start() {
        this.state = "recording";
      }
      stop() {
        this.state = "inactive";
        this.ondataavailable?.({
          data: new Blob(["ok"], { type: this.mimeType }),
        });
        this.onstop?.();
      }
    }

    const store = audioStore.createMemoryAudioStore();
    const warnings = [];
    let wallMs = 0;
    const live = new recorder.LiveAudioRecorder({
      classroomId: "cls-onstop-inactive",
      store,
      recorderCtor: StoppableMediaRecorder,
      now: () => wallMs,
      onWarning: (msg) => warnings.push(msg),
    });

    const stream = { id: "same-stream" };
    await live.attachStream(stream, 0);
    assert.equal(instances.length, 1);

    // Unexpected onstop without onerror
    wallMs = 2_000;
    instances[0].state = "inactive";
    instances[0].onstop?.();
    assert.equal(warnings.length, 1);

    // Same-stream reattach recovers
    wallMs = 3_000;
    await live.attachStream(stream, 3_000);
    assert.equal(instances.length, 2);

    // Recorder silently becomes inactive without firing events -> same-stream reattach still restarts
    wallMs = 5_000;
    instances[1].state = "inactive";
    await live.attachStream(stream, 5_000);
    assert.equal(instances.length, 3);

    wallMs = 7_000;
    await live.stop();
    assert.equal(warnings.length, 1);
    const loaded = await store.getClassroomAudio("cls-onstop-inactive");
    assert.ok(loaded);
    assert.equal(loaded.sessions.length, 1);
    assert.equal(await loaded.sessions[0].blob.text(), "ok");
  }

  // 2. Transient recorder.start() throw warns and recovers on a subsequent healthy stream
  {
    let startAttempts = 0;
    const instances = [];
    class TransientStartErrorRecorder {
      static isTypeSupported(mime) {
        return mime === "audio/webm";
      }
      constructor(stream, options) {
        this.stream = stream;
        this.mimeType = options?.mimeType || "audio/webm";
        this.state = "inactive";
        this.ondataavailable = null;
        this.onerror = null;
        this.onstop = null;
        instances.push(this);
      }
      start() {
        startAttempts += 1;
        if (startAttempts === 1) {
          throw new Error("Transient start failure");
        }
        this.state = "recording";
      }
      stop() {
        this.state = "inactive";
        this.ondataavailable?.({
          data: new Blob(["recovered-after-start-throw"], { type: this.mimeType }),
        });
        this.onstop?.();
      }
    }

    const baseStore = audioStore.createMemoryAudioStore();
    const closedTokens = [];
    const store = {
      ...baseStore,
      openLiveSession(classroomId) {
        return baseStore.openLiveSession(classroomId);
      },
      closeLiveSession(handle) {
        closedTokens.push(handle.sessionToken);
        baseStore.closeLiveSession(handle);
      },
    };
    const warnings = [];
    let wallMs = 0;
    const live = new recorder.LiveAudioRecorder({
      classroomId: "cls-start-throw",
      store,
      recorderCtor: TransientStartErrorRecorder,
      now: () => wallMs,
      onWarning: (msg) => warnings.push(msg),
    });

    await live.attachStream({ id: "bad-stream" }, 0);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /转写与笔记不受影响/);
    assert.equal(closedTokens.length, 1);

    wallMs = 5_000;
    await live.attachStream({ id: "healthy-stream" }, 5_000);
    assert.equal(instances.length, 2);
    wallMs = 9_000;
    await live.stop();

    assert.equal(warnings.length, 1);
    assert.equal(closedTokens.length, 2);
    const loaded = await baseStore.getClassroomAudio("cls-start-throw");
    assert.ok(loaded);
    assert.equal(loaded.sessions.length, 1);
    assert.equal(
      await loaded.sessions[0].blob.text(),
      "recovered-after-start-throw",
    );
  }

  // 3. Constructor throw warns and recovers on a subsequent healthy stream
  {
    const instances = [];
    class TransientCtorErrorRecorder {
      static isTypeSupported(mime) {
        return mime === "audio/webm";
      }
      constructor(stream, options) {
        if (stream.id === "broken-ctor-stream") {
          throw new Error("Unsupported track configuration");
        }
        this.stream = stream;
        this.mimeType = options?.mimeType || "audio/webm";
        this.state = "inactive";
        this.ondataavailable = null;
        this.onerror = null;
        this.onstop = null;
        instances.push(this);
      }
      start() {
        this.state = "recording";
      }
      stop() {
        this.state = "inactive";
        this.ondataavailable?.({
          data: new Blob(["recovered-after-ctor-throw"], { type: this.mimeType }),
        });
        this.onstop?.();
      }
    }

    const store = audioStore.createMemoryAudioStore();
    const warnings = [];
    let wallMs = 0;
    const live = new recorder.LiveAudioRecorder({
      classroomId: "cls-ctor-throw",
      store,
      recorderCtor: TransientCtorErrorRecorder,
      now: () => wallMs,
      onWarning: (msg) => warnings.push(msg),
    });

    await live.attachStream({ id: "broken-ctor-stream" }, 0);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /转写与笔记不受影响/);
    assert.equal(instances.length, 0);

    wallMs = 4_000;
    await live.attachStream({ id: "healthy-ctor-stream" }, 4_000);
    assert.equal(instances.length, 1);
    wallMs = 8_000;
    await live.stop();

    assert.equal(warnings.length, 1);
    const loaded = await store.getClassroomAudio("cls-ctor-throw");
    assert.ok(loaded);
    assert.equal(loaded.sessions.length, 1);
    assert.equal(
      await loaded.sessions[0].blob.text(),
      "recovered-after-ctor-throw",
    );
  }

  // 4. Intentional stop() and attachStream(null) do not emit warnings
  {
    class CleanMediaRecorder {
      static isTypeSupported(mime) {
        return mime === "audio/webm";
      }
      constructor(stream, options) {
        this.stream = stream;
        this.mimeType = options?.mimeType || "audio/webm";
        this.state = "inactive";
        this.ondataavailable = null;
        this.onerror = null;
        this.onstop = null;
      }
      start() {
        this.state = "recording";
      }
      stop() {
        this.state = "inactive";
        this.ondataavailable?.({
          data: new Blob(["clean-stop"], { type: this.mimeType }),
        });
        this.onstop?.();
      }
    }

    const store = audioStore.createMemoryAudioStore();
    const warnings = [];
    const live = new recorder.LiveAudioRecorder({
      classroomId: "cls-clean-stop",
      store,
      recorderCtor: CleanMediaRecorder,
      now: () => 1_000,
      onWarning: (msg) => warnings.push(msg),
    });

    await live.attachStream({ id: "clean-1" }, 0);
    await live.attachStream(null, 2_000);
    await live.attachStream({ id: "clean-2" }, 4_000);
    await live.stop();
    assert.equal(warnings.length, 0);
  }
});


