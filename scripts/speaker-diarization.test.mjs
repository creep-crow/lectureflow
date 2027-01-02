import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function transpileToDataUrl(source, replacements = {}) {
  let js = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
    },
  }).outputText;
  for (const [specifier, url] of Object.entries(replacements)) {
    js = js
      .replaceAll(`"${specifier}"`, JSON.stringify(url))
      .replaceAll(`'${specifier}'`, JSON.stringify(url));
  }
  return "data:text/javascript;base64," + Buffer.from(js).toString("base64");
}

function createD1Adapter(sqlite) {
  function prepare(sql) {
    return {
      _sql: sql,
      _params: [],
      bind(...params) {
        this._params = params;
        return this;
      },
      async first() {
        const row = sqlite.prepare(this._sql).get(...this._params);
        return row ?? null;
      },
      async all() {
        const results = sqlite.prepare(this._sql).all(...this._params);
        return { results };
      },
      async run() {
        const info = sqlite.prepare(this._sql).run(...this._params);
        return { meta: { changes: Number(info.changes) } };
      },
    };
  }
  return {
    prepare,
    async batch(stmts) {
      const results = [];
      sqlite.exec("BEGIN");
      try {
        for (const s of stmts) {
          const isWrite = /\b(INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b/i.test(
            s._sql,
          );
          if (!isWrite && /^\s*(SELECT|WITH)\b/i.test(s._sql)) {
            results.push({ results: sqlite.prepare(s._sql).all(...s._params) });
          } else {
            const info = sqlite.prepare(s._sql).run(...s._params);
            results.push({ meta: { changes: Number(info.changes) } });
          }
        }
        sqlite.exec("COMMIT");
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
      return results;
    },
  };
}

async function applyMigrations(sqlite, upToPrefix) {
  const dir = path.join(root, "drizzle");
  const files = (await readdir(dir))
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of files) {
    if (upToPrefix && file > upToPrefix) break;
    const sql = await readFile(path.join(dir, file), "utf8");
    const statements = sql
      .split("--> statement-breakpoint")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const stmt of statements) {
      sqlite.exec(stmt);
    }
  }
}

let activeDb;

async function loadModules() {
  const typesSrc = await readFile(path.join(root, "lib/classroom-types.ts"), "utf8");
  const typesUrl = transpileToDataUrl(typesSrc);

  const semanticSrc = await readFile(path.join(root, "lib/semantic-translation.ts"), "utf8");
  const semanticUrl = transpileToDataUrl(semanticSrc);

  const resilienceSrc = await readFile(path.join(root, "lib/gemini-resilience.ts"), "utf8");
  const resilienceUrl = transpileToDataUrl(resilienceSrc, {
    "./classroom-types": typesUrl,
  });

  const abortSrc = await readFile(path.join(root, "lib/abortable-sleep.ts"), "utf8");
  const abortUrl = transpileToDataUrl(abortSrc);

  const retryAfterSrc = await readFile(path.join(root, "lib/retry-after.ts"), "utf8");
  const retryAfterUrl = transpileToDataUrl(retryAfterSrc);

  const noopStubUrl = transpileToDataUrl(`
    export class WebCodecsUnsupportedError extends Error {}
    export function runStreamingDecode() {}
    export function probeMediaDuration() {}
    export function scanContainerDecodedBounds() {}
    export function scanMp3DecodedBounds() {}
    export class BoundedPcmChunker {}
    export class StreamingResampler {}
    export class MicCapture {}
    export function bytesToBase64(bytes) { return Buffer.from(bytes).toString("base64"); }
    export function estimateChunkCount() { return 0; }
    export function float32ToInt16PcmBytes() { return new Uint8Array(0); }
    export function resolveChunkWindow() { return { chunkSamples: 16000, overlapSamples: 0 }; }
    export function computeBackoffDelay() { return 10; }
    export function isAuthFailure() { return false; }
    export function isRetryableGeminiError() { return false; }
    export function mapMicError(e) { return e; }
  `);

  const chunksSrc = await readFile(path.join(root, "lib/gemini-chunks.ts"), "utf8");
  const chunksUrl = transpileToDataUrl(chunksSrc, {
    "./abortable-sleep": abortUrl,
    "./classroom-types": typesUrl,
    "./gemini-resilience": resilienceUrl,
    "./mic-capture": noopStubUrl,
    "./retry-after": retryAfterUrl,
  });

  const fastSrc = await readFile(path.join(root, "lib/fast-translation.ts"), "utf8");
  const fastUrl = transpileToDataUrl(fastSrc, {
    "./semantic-translation": semanticUrl,
    "./retry-after": retryAfterUrl,
  });

  const pollingSrc = await readFile(path.join(root, "lib/classroom-polling.ts"), "utf8");
  const pollingUrl = transpileToDataUrl(pollingSrc);

  const clientSrc = await readFile(path.join(root, "lib/classroom-client.ts"), "utf8");
  const clientUrl = transpileToDataUrl(clientSrc, {
    "./abortable-sleep": abortUrl,
    "./classroom-types": typesUrl,
    "./classroom-polling": pollingUrl,
    "./semantic-translation": semanticUrl,
  });

  const mediaSrc = await readFile(path.join(root, "lib/media-import.ts"), "utf8");
  const mediaUrl = transpileToDataUrl(mediaSrc, {
    "./abortable-sleep": abortUrl,
    "./classroom-client": clientUrl,
    "./classroom-types": typesUrl,
    "./gemini-chunks": chunksUrl,
    "./gemini-resilience": resilienceUrl,
    "./media-decode-engine": noopStubUrl,
    "./media-demuxer": noopStubUrl,
    "./media-stream-processor": noopStubUrl,
    "./mic-capture": noopStubUrl,
    "./retry-after": retryAfterUrl,
  });

  globalThis.__TEST_SPEAKER_DB__ = () => activeDb;
  const serverUrl = transpileToDataUrl(`
    export class HttpError extends Error {
      constructor(status, message) { super(message); this.status = status; }
    }
    export function db() { return globalThis.__TEST_SPEAKER_DB__(); }
  `);
  const storeSrc = await readFile(path.join(root, "lib/classroom-store.ts"), "utf8");
  const storeUrl = transpileToDataUrl(storeSrc, {
    "./server": serverUrl,
    "./classroom-types": typesUrl,
    "./semantic-translation": semanticUrl,
    "./classroom-types": typesUrl,
  });

  const zodUrl = import.meta.resolve("zod");
  const cloudflareWorkersStubUrl = transpileToDataUrl("export const env = {};");
  const realServerSrc = await readFile(path.join(root, "lib/server.ts"), "utf8");
  const realServerUrl = transpileToDataUrl(realServerSrc, {
    "cloudflare:workers": cloudflareWorkersStubUrl,
    zod: zodUrl,
  });
  const providerUsageSrc = await readFile(
    path.join(root, "lib/provider-usage.ts"),
    "utf8",
  );
  const providerUsageUrl = transpileToDataUrl(providerUsageSrc);
  const usageStoreStubUrl = transpileToDataUrl(
    "export function scheduleProviderUsage() {}",
  );
  const transcribeRouteSrc = await readFile(
    path.join(root, "app/api/gemini/transcribe/route.ts"),
    "utf8",
  );
  const transcribeRouteUrl = transpileToDataUrl(transcribeRouteSrc, {
    zod: zodUrl,
    "@/lib/server": realServerUrl,
    "@/lib/classroom-types": typesUrl,
    "@/lib/gemini-resilience": resilienceUrl,
    "@/lib/provider-usage": providerUsageUrl,
    "@/lib/usage-store": usageStoreStubUrl,
  });

  const [types, semantic, resilience, fast, client, chunks, media, store, transcribeRoute] =
    await Promise.all([
      import(typesUrl),
      import(semanticUrl),
      import(resilienceUrl),
      import(fastUrl),
      import(clientUrl),
      import(chunksUrl),
      import(mediaUrl),
      import(storeUrl),
      import(transcribeRouteUrl),
    ]);

  return {
    types,
    semantic,
    resilience,
    fast,
    client,
    chunks,
    media,
    store,
    transcribePost: transcribeRoute.POST,
  };
}

test("migration 0011 upgrades a 0009 DB cleanly (with or without PR #135 0010 migration in either order) and preserves legacy classrooms without speaker metadata", async () => {
  const { store } = await loadModules();
  const sql0010ManuallyEdited =
    "ALTER TABLE `segments` ADD `manually_edited` integer DEFAULT 0 NOT NULL;";
  const sql0011 = await readFile(
    path.join(root, "drizzle/0011_speaker_diarization.sql"),
    "utf8",
  );
  const runSqlStatements = (sqlite, sql) => {
    for (const stmt of sql
      .split("--> statement-breakpoint")
      .map((s) => s.trim())
      .filter(Boolean)) {
      sqlite.exec(stmt);
    }
  };

  // Order A: 0009 -> 0011 -> 0010 (speaker diarization merges first, then #135)
  const sqliteA = new DatabaseSync(":memory:");
  await applyMigrations(sqliteA, "0009_fts5_grouped_backfill.sql");
  activeDb = createD1Adapter(sqliteA);

  const created = await store.createClassroom("u1", "Legacy Lecture");
  await store.saveSegments("u1", created.id, [
    {
      id: "seg-legacy-1",
      offset_ms: 1000,
      english: "Welcome to week one.",
      chinese: "欢迎来到第一周。",
      translation_group: [],
    },
  ]);

  runSqlStatements(sqliteA, sql0011);
  runSqlStatements(sqliteA, sql0010ManuallyEdited);

  // Fresh D1 wrapper so weakset cache treats post-0011 DB as migrated
  activeDb = createD1Adapter(sqliteA);
  const loadedA = await store.readClassroom("u1", created.id);
  assert.deepEqual(loadedA.classroom.speaker_labels, {});
  assert.equal(loadedA.segments.length, 1);
  assert.equal(loadedA.segments[0].speaker, undefined);
  assert.equal("speaker" in loadedA.segments[0], false);
  const colsA = sqliteA
    .prepare("PRAGMA table_info(segments)")
    .all()
    .map((r) => r.name);
  assert.ok(colsA.includes("speaker"));
  assert.ok(colsA.includes("manually_edited"));
  sqliteA.close();

  // Order B: 0009 -> 0010 -> 0011 (#135 merges first, then speaker diarization)
  const sqliteB = new DatabaseSync(":memory:");
  await applyMigrations(sqliteB, "0009_fts5_grouped_backfill.sql");
  runSqlStatements(sqliteB, sql0010ManuallyEdited);
  runSqlStatements(sqliteB, sql0011);
  const colsB = sqliteB
    .prepare("PRAGMA table_info(segments)")
    .all()
    .map((r) => r.name);
  assert.ok(colsB.includes("speaker"));
  assert.ok(colsB.includes("manually_edited"));
  sqliteB.close();
});

test("concurrent speaker relabel between SELECT and batch rejects refineTranslations and grouped saveSegments with 409 and leaves FTS unchanged", async () => {
  const { store } = await loadModules();
  const sqlite = new DatabaseSync(":memory:");
  await applyMigrations(sqlite);
  const baseAdapter = createD1Adapter(sqlite);
  activeDb = baseAdapter;

  const readFtsRows = (classroomId) =>
    sqlite
      .prepare(
        "SELECT source_type, source_id, content FROM classroom_search_fts WHERE classroom_id=? ORDER BY source_type, source_id",
      )
      .all(classroomId);

  try {
    const owner = "u-race";
    const room = await store.createClassroom(owner, "Diarization Race");
    const s1 = crypto.randomUUID();
    const s2 = crypto.randomUUID();
    await store.saveSegments(owner, room.id, [
      {
        id: s1,
        offset_ms: 1000,
        english: "Alpha hypothesis starts here.",
        chinese: "阿尔法假设从这里开始。",
        translation_group: [],
        speaker: "speaker_1",
      },
      {
        id: s2,
        offset_ms: 2000,
        english: "Beta observation follows next.",
        chinese: "贝塔观察紧随其后。",
        translation_group: [],
        speaker: "speaker_1",
      },
    ]);

    // Case 1: refineTranslations reads two speaker_1 segments; concurrent PATCH
    // relabels s2 to speaker_2 before refineTranslations submits its batch.
    let refineIntercepted = false;
    let revAfterPatch = -1;
    let ftsAfterPatch = null;
    activeDb = {
      prepare: baseAdapter.prepare.bind(baseAdapter),
      async batch(stmts) {
        if (
          !refineIntercepted &&
          stmts.some((s) => /\bUPDATE\s+segments\s+SET/i.test(s._sql))
        ) {
          refineIntercepted = true;
          activeDb = baseAdapter;
          const patched = await store.updateSegment(owner, room.id, s2, {
            speaker: "speaker_2",
          });
          assert.equal(patched.segment.speaker, "speaker_2");
          revAfterPatch = patched.segments_revision;
          ftsAfterPatch = readFtsRows(room.id);
        }
        return baseAdapter.batch(stmts);
      },
    };

    await assert.rejects(
      () =>
        store.refineTranslations(
          owner,
          room.id,
          [
            {
              id: s1,
              english: "Alpha hypothesis starts here.",
              chinese: "阿尔法假设从这里开始。",
              translation_group: [],
            },
            {
              id: s2,
              english: "Beta observation follows next.",
              chinese: "贝塔观察紧随其后。",
              translation_group: [],
            },
          ],
          [{ ids: [s1, s2], translation: "不应提交的跨发言人精修译文。" }],
        ),
      (err) => err?.status === 409,
    );
    assert.equal(refineIntercepted, true);

    const afterRefine = await store.readClassroom(owner, room.id);
    assert.equal(afterRefine.classroom.segments_revision, revAfterPatch);
    const row1 = afterRefine.segments.find((r) => r.id === s1);
    const row2 = afterRefine.segments.find((r) => r.id === s2);
    assert.equal(row1.speaker, "speaker_1");
    assert.equal(row2.speaker, "speaker_2");
    assert.deepEqual(row1.translation_group, []);
    assert.deepEqual(row2.translation_group, []);
    assert.equal(row1.chinese, "阿尔法假设从这里开始。");
    assert.equal(row2.chinese, "贝塔观察紧随其后。");
    assert.deepEqual(readFtsRows(room.id), ftsAfterPatch);
    assert.equal(
      (await store.managedClassrooms(owner, false, "跨发言人精修", 0, "transcript"))
        .total,
      0,
    );

    // Case 2: grouped saveSegments reads two speaker_1 segments; concurrent PATCH
    // relabels s4 to speaker_2 before saveSegments submits its batch.
    const s3 = crypto.randomUUID();
    const s4 = crypto.randomUUID();
    await store.saveSegments(owner, room.id, [
      {
        id: s3,
        offset_ms: 3000,
        english: "Gamma premise begins.",
        chinese: "伽马前提开始。",
        translation_group: [],
        speaker: "speaker_1",
      },
      {
        id: s4,
        offset_ms: 4000,
        english: "Delta conclusion ends.",
        chinese: "德尔塔结论结束。",
        translation_group: [],
        speaker: "speaker_1",
      },
    ]);

    let saveIntercepted = false;
    let revAfterSavePatch = -1;
    let ftsAfterSavePatch = null;
    activeDb = {
      prepare: baseAdapter.prepare.bind(baseAdapter),
      async batch(stmts) {
        if (
          !saveIntercepted &&
          stmts.some((s) => /\bINSERT\s+INTO\s+segments/i.test(s._sql))
        ) {
          saveIntercepted = true;
          activeDb = baseAdapter;
          const patched = await store.updateSegment(owner, room.id, s4, {
            speaker: "speaker_2",
          });
          assert.equal(patched.segment.speaker, "speaker_2");
          revAfterSavePatch = patched.segments_revision;
          ftsAfterSavePatch = readFtsRows(room.id);
        }
        return baseAdapter.batch(stmts);
      },
    };

    await assert.rejects(
      () =>
        store.saveSegments(owner, room.id, [
          {
            id: s3,
            offset_ms: 3000,
            english: "Gamma premise begins.",
            chinese: "不应提交的跨发言人分组译文。",
            translation_group: [s3, s4],
            speaker: "speaker_1",
          },
          {
            id: s4,
            offset_ms: 4000,
            english: "Delta conclusion ends.",
            chinese: "",
            translation_group: [],
            speaker: "speaker_1",
          },
        ]),
      (err) => err?.status === 409,
    );
    assert.equal(saveIntercepted, true);

    const afterSave = await store.readClassroom(owner, room.id);
    assert.equal(afterSave.classroom.segments_revision, revAfterSavePatch);
    const row3 = afterSave.segments.find((r) => r.id === s3);
    const row4 = afterSave.segments.find((r) => r.id === s4);
    assert.equal(row3.speaker, "speaker_1");
    assert.equal(row4.speaker, "speaker_2");
    assert.deepEqual(row3.translation_group, []);
    assert.deepEqual(row4.translation_group, []);
    assert.equal(row3.chinese, "伽马前提开始。");
    assert.equal(row4.chinese, "德尔塔结论结束。");
    assert.deepEqual(readFtsRows(room.id), ftsAfterSavePatch);
    assert.equal(
      (await store.managedClassrooms(owner, false, "跨发言人分组", 0, "transcript"))
        .total,
      0,
    );
    assert.equal(
      (await store.managedClassrooms(owner, false, "Delta", 0, "transcript"))
        .total,
      1,
    );

    // Case 3: Delayed replays after PATCH clears a segment's speaker to null.
    // Save A and B with speaker_1, then PATCH B with { speaker: null }.
    // Neither an ordinary POST replay of B nor a grouped [A, B] POST replay
    // may restore speaker_1 or merge across the cleared speaker boundary.
    const replayRoom = await store.createClassroom(owner, "Delayed Replay Room");
    const segA = crypto.randomUUID();
    const segB = crypto.randomUUID();
    const initialSaved = await store.saveSegments(owner, replayRoom.id, [
      {
        id: segA,
        offset_ms: 1000,
        english: "First utterance from speaker one.",
        chinese: "发言人一的第一句话。",
        translation_group: [],
        speaker: "speaker_1",
      },
      {
        id: segB,
        offset_ms: 2000,
        english: "Second utterance initially speaker one.",
        chinese: "最初标记为发言人一的第二句话。",
        translation_group: [],
        speaker: "speaker_1",
      },
    ]);
    assert.equal(initialSaved.saved, 2);
    assert.equal(initialSaved.segments_revision, 1);

    const clearedB = await store.updateSegment(owner, replayRoom.id, segB, {
      speaker: null,
      expected_segments_revision: initialSaved.segments_revision,
    });
    assert.equal(clearedB.segment.speaker, undefined);
    assert.equal(clearedB.segments_revision, 2);
    const ftsAfterClear = readFtsRows(replayRoom.id);

    // 3a: Delayed ordinary POST replaying original B with speaker_1 must NOT restore speaker_1.
    await store.saveSegments(owner, replayRoom.id, [
      {
        id: segB,
        offset_ms: 2000,
        english: "Second utterance initially speaker one.",
        chinese: "最初标记为发言人一的第二句话。",
        translation_group: [],
        speaker: "speaker_1",
      },
    ]);
    const afterOrdinaryReplay = await store.readClassroom(owner, replayRoom.id);
    const replayedRowA = afterOrdinaryReplay.segments.find((r) => r.id === segA);
    const replayedRowB = afterOrdinaryReplay.segments.find((r) => r.id === segB);
    assert.equal(replayedRowA.speaker, "speaker_1");
    assert.equal(replayedRowB.speaker, undefined);

    // 3b: Delayed grouped [A, B] POST replay must be rejected (400) and leave rows & FTS unmerged.
    const revBeforeGroupedReplay = afterOrdinaryReplay.classroom.segments_revision;
    const ftsBeforeGroupedReplay = readFtsRows(replayRoom.id);
    await assert.rejects(
      () =>
        store.saveSegments(owner, replayRoom.id, [
          {
            id: segA,
            offset_ms: 1000,
            english: "First utterance from speaker one.",
            chinese: "不应跨越已清除发言人边界的合并译文。",
            translation_group: [segA, segB],
            speaker: "speaker_1",
          },
          {
            id: segB,
            offset_ms: 2000,
            english: "Second utterance initially speaker one.",
            chinese: "",
            translation_group: [],
            speaker: "speaker_1",
          },
        ]),
      (err) => err?.status === 400,
    );
    const afterGroupedReplay = await store.readClassroom(owner, replayRoom.id);
    assert.equal(
      afterGroupedReplay.classroom.segments_revision,
      revBeforeGroupedReplay,
    );
    const finalRowA = afterGroupedReplay.segments.find((r) => r.id === segA);
    const finalRowB = afterGroupedReplay.segments.find((r) => r.id === segB);
    assert.equal(finalRowA.speaker, "speaker_1");
    assert.equal(finalRowB.speaker, undefined);
    assert.deepEqual(finalRowA.translation_group, []);
    assert.deepEqual(finalRowB.translation_group, []);
    assert.equal(finalRowA.chinese, "发言人一的第一句话。");
    assert.equal(finalRowB.chinese, "最初标记为发言人一的第二句话。");
    assert.deepEqual(readFtsRows(replayRoom.id), ftsBeforeGroupedReplay);
    assert.deepEqual(readFtsRows(replayRoom.id), ftsAfterClear);
    assert.equal(
      (
        await store.managedClassrooms(
          owner,
          false,
          "不应跨越已清除发言人边界",
          0,
          "transcript",
        )
      ).total,
      0,
    );
  } finally {
    activeDb = baseAdapter;
    sqlite.close();
  }
});

test("classroom-store persists speaker IDs, enforces cross-speaker merge rejection, supports speaker reassignment and global speaker_labels with 409", async () => {
  const { store } = await loadModules();
  const sqlite = new DatabaseSync(":memory:");
  await applyMigrations(sqlite);
  activeDb = createD1Adapter(sqlite);

  const c = await store.createClassroom("u1", "Seminar");

  // Save segments with speakers
  const saved = await store.saveSegments("u1", c.id, [
    {
      id: "s1",
      offset_ms: 0,
      english: "Let us begin.",
      chinese: "我们开始吧。",
      translation_group: [],
      speaker: "speaker_1",
    },
    {
      id: "s2",
      offset_ms: 5000,
      english: "I have a question.",
      chinese: "我有一个问题。",
      translation_group: [],
      speaker: "speaker_2",
    },
  ]);
  assert.equal(saved.saved, 2);

  // Reject invalid speaker ID
  await assert.rejects(
    () =>
      store.saveSegments("u1", c.id, [
        {
          id: "s-bad",
          offset_ms: 8000,
          english: "Bad speaker.",
          chinese: "",
          translation_group: [],
          speaker: "speaker with spaces!",
        },
      ]),
    (err) => err.status === 400,
  );

  // Reject cross-speaker merge in saveSegments
  await assert.rejects(
    () =>
      store.saveSegments("u1", c.id, [
        {
          id: "s1",
          offset_ms: 0,
          english: "Let us begin.",
          chinese: "合并翻译",
          translation_group: ["s1", "s2"],
          speaker: "speaker_1",
        },
        {
          id: "s2",
          offset_ms: 5000,
          english: "I have a question.",
          chinese: "",
          translation_group: ["s1", "s2"],
          speaker: "speaker_2",
        },
      ]),
    (err) => err.status === 400,
  );

  // Reject cross-speaker merge in refineTranslations
  await assert.rejects(
    () =>
      store.refineTranslations(
        "u1",
        c.id,
        [
          { id: "s1", english: "Let us begin.", chinese: "我们开始吧。", translation_group: [] },
          { id: "s2", english: "I have a question.", chinese: "我有一个问题。", translation_group: [] },
        ],
        [{ ids: ["s1", "s2"], translation: "跨发言人合并" }],
      ),
    (err) => err.status === 400,
  );

  // Speaker-only updateSegment reassignment
  const reassigned = await store.updateSegment("u1", c.id, "s2", {
    speaker: "speaker_1",
    expected_segments_revision: saved.segments_revision,
  });
  assert.equal(reassigned.segment.speaker, "speaker_1");
  assert.equal(reassigned.segment.english, "I have a question.");
  assert.equal(reassigned.segment.chinese, "我有一个问题。");

  // Clear speaker to null
  const cleared = await store.updateSegment("u1", c.id, "s2", {
    speaker: null,
    expected_segments_revision: reassigned.segments_revision,
  });
  assert.equal(cleared.segment.speaker, undefined);

  // Stale revision returns 409
  await assert.rejects(
    () =>
      store.updateSegment("u1", c.id, "s1", {
        speaker: "speaker_2",
        expected_segments_revision: 0,
      }),
    (err) => err.status === 409,
  );

  // Save classroom speaker_labels with sanitization and optimistic concurrency on speaker_labels_revision
  const initialSpeakerLabelsRev = c.speaker_labels_revision ?? 0;
  const updatedClassroom = await store.saveSpeakerLabels(
    "u1",
    c.id,
    { speaker_1: "  Prof.\nLin  ", speaker_2: "Alex" },
    initialSpeakerLabelsRev,
  );
  assert.deepEqual(updatedClassroom.speaker_labels, {
    speaker_1: "Prof. Lin",
    speaker_2: "Alex",
  });
  assert.equal(
    updatedClassroom.speaker_labels_revision,
    initialSpeakerLabelsRev + 1,
  );
  assert.equal(updatedClassroom.revision, c.revision);

  await assert.rejects(
    () =>
      store.saveSpeakerLabels(
        "u1",
        c.id,
        { speaker_1: "Stale" },
        initialSpeakerLabelsRev,
      ),
    (err) => err.status === 409,
  );
});

test("parseDiarizedTranscribeText parses JSON, fenced JSON, Speaker N lines, and falls back to plain text", async () => {
  const { resilience } = await loadModules();

  const jsonParsed = resilience.parseDiarizedTranscribeText(
    JSON.stringify({
      turns: [
        { speaker: "Speaker 1", text: "Hello everyone." },
        { speaker: "speaker_2", text: "Thanks professor." },
      ],
    }),
  );
  assert.deepEqual(jsonParsed.turns, [
    { speaker: "speaker_1", text: "Hello everyone." },
    { speaker: "speaker_2", text: "Thanks professor." },
  ]);
  assert.equal(jsonParsed.text, "Hello everyone. Thanks professor.");

  const fenced = resilience.parseDiarizedTranscribeText(
    "```json\n{\"turns\":[{\"speaker\":\"speaker_1\",\"text\":\"Line one.\"}]}\n```",
  );
  assert.deepEqual(fenced.turns, [{ speaker: "speaker_1", text: "Line one." }]);

  const colonLines = resilience.parseDiarizedTranscribeText(
    "Speaker 1: First point.\nSpeaker 2: Follow-up question.",
  );
  assert.deepEqual(colonLines.turns, [
    { speaker: "speaker_1", text: "First point." },
    { speaker: "speaker_2", text: "Follow-up question." },
  ]);

  const plain = resilience.parseDiarizedTranscribeText(
    "Unattributed fallback sentence without tags.",
  );
  assert.equal(plain.text, "Unattributed fallback sentence without tags.");
  assert.deepEqual(plain.turns, [
    { text: "Unattributed fallback sentence without tags." },
  ]);

  const empty = resilience.parseDiarizedTranscribeText("   ");
  assert.equal(empty.text, "");
  assert.deepEqual(empty.turns, []);
});

test("transcribeMediaChunks passes previousSpeakers across chunks, trims overlap on first turn, and falls back cleanly", async () => {
  const { media } = await loadModules();
  const seenPrevSpeakers = [];
  const emitted = [];
  const pcm = new Uint8Array(3200);
  const chunks = [
    { index: 0, total: 2, startSample: 0, endSample: 1600, offsetMs: 0, hasOverlap: false, pcm },
    { index: 1, total: 2, startSample: 1600, endSample: 3200, offsetMs: 17000, hasOverlap: true, pcm },
  ];

  let call = 0;
  await media.transcribeMediaChunks({
    chunks,
    transcribe: async (_b64, _prevText, _signal, prevSpeakers) => {
      seenPrevSpeakers.push(prevSpeakers ? [...prevSpeakers] : undefined);
      call++;
      if (call === 1) {
        return {
          text: "Welcome to lecture one. Any questions so far?",
          turns: [
            { speaker: "speaker_1", text: "Welcome to lecture one. Any questions so far?" },
          ],
        };
      }
      return {
        text: "questions so far? Yes, about the midterm.",
        turns: [
          { speaker: "speaker_1", text: "questions so far?" },
          { speaker: "speaker_2", text: "Yes, about the midterm." },
        ],
      };
    },
    onChunkTranscript: (result) => {
      emitted.push(result);
    },
  });

  assert.equal(seenPrevSpeakers[0], undefined);
  assert.equal(seenPrevSpeakers[1]?.length, 1);
  assert.equal(seenPrevSpeakers[1]?.[0].speaker, "speaker_1");
  assert.deepEqual(emitted[1].turns, [
    { speaker: "speaker_2", text: "Yes, about the midterm." },
  ]);
  assert.equal(emitted[1].text, "Yes, about the midterm.");
});

test("semantic-translation and fast-translation enforce speaker boundaries", async () => {
  const { semantic, fast } = await loadModules();

  const fragments = [
    { id: "a", text: "First clause", speaker: "speaker_1" },
    { id: "b", text: "second clause", speaker: "speaker_1" },
    { id: "c", text: "interrupting question", speaker: "speaker_2" },
  ];

  // Same speaker merge is valid
  assert.doesNotThrow(() =>
    semantic.validateGroups(fragments, [
      { ids: ["a", "b"], translation: "第一二句" },
      { ids: ["c"], translation: "打断问题" },
    ]),
  );

  // Cross-speaker merge is rejected
  assert.throws(() =>
    semantic.validateGroups(fragments, [
      { ids: ["a", "b", "c"], translation: "跨发言人" },
    ]),
  );

  // displaySegments splits accidental cross-speaker group
  const displayed = semantic.displaySegments([
    {
      id: "a",
      offset_ms: 0,
      english: "First clause",
      chinese: "合并译文",
      translation_group: ["a", "c"],
      speaker: "speaker_1",
    },
    {
      id: "c",
      offset_ms: 3000,
      english: "Interrupting question",
      chinese: "",
      translation_group: ["a", "c"],
      speaker: "speaker_2",
    },
  ]);
  assert.equal(displayed.length, 2);
  assert.equal(displayed[0].speaker, "speaker_1");
  assert.equal(displayed[1].speaker, "speaker_2");

  // refinementWindow stops at speaker boundaries
  const win = fast.refinementWindow(
    [
      {
        id: "a",
        offset_ms: 0,
        english: "One incomplete",
        chinese: "一",
        translation_group: [],
        speaker: "speaker_1",
      },
      {
        id: "b",
        offset_ms: 2000,
        english: "two incomplete",
        chinese: "二",
        translation_group: [],
        speaker: "speaker_1",
      },
      {
        id: "c",
        offset_ms: 4000,
        english: "three different speaker",
        chinese: "三",
        translation_group: [],
        speaker: "speaker_2",
      },
    ],
    new Set(["a", "b", "c"]),
  );
  assert.ok(win);
  assert.deepEqual(
    win.fragments.map((item) => item.id),
    ["a", "b"],
  );
});

test("clipboard copy and all 7 export formats include resolved speakers, honor includeSpeakers=false, and keep legacy classrooms clean", async () => {
  const { client } = await loadModules();
  const speakerData = {
    classroom: {
      id: "cls-1",
      title: "AI Seminar",
      created_at: "2026-05-01T10:00:00Z",
      notes: "",
      speaker_labels: { speaker_1: "Prof. Lin", speaker_2: "Alex" },
      revision: 1,
    },
    segments: [
      {
        id: "s1",
        offset_ms: 0,
        english: "Today we cover transformers.",
        chinese: "今天我们讲 Transformer。",
        translation_group: [],
        speaker: "speaker_1",
      },
      {
        id: "s2",
        offset_ms: 5000,
        english: "Could you explain self-attention?",
        chinese: "您能解释一下自注意力吗？",
        translation_group: [],
        speaker: "speaker_2",
      },
    ],
    analyses: [],
  };

  // Clipboard copy with and without speakers
  const copiedWith = client.formatTranscriptForCopy(speakerData.segments, {
    speakerLabels: speakerData.classroom.speaker_labels,
    includeSpeakers: true,
  });
  assert.match(copiedWith, /\[00:00\] Prof\. Lin: Today we cover transformers\./);
  assert.match(copiedWith, /\[00:05\] Alex: Could you explain self-attention\?/);

  const copiedWithout = client.formatTranscriptForCopy(speakerData.segments, {
    speakerLabels: speakerData.classroom.speaker_labels,
    includeSpeakers: false,
  });
  assert.doesNotMatch(copiedWithout, /Prof\. Lin|Alex/);

  // All 7 export formats with speakers
  const formats = ["md", "txt", "srt", "vtt", "csv", "json", "html"];
  for (const format of formats) {
    const withSpk = client.buildClassroomExport(speakerData, {
      format,
      includeSpeakers: true,
    }).content;
    assert.ok(
      withSpk.includes("Prof. Lin") && withSpk.includes("Alex"),
      `format ${format} should include resolved speaker names`,
    );

    const withoutSpk = client.buildClassroomExport(speakerData, {
      format,
      includeSpeakers: false,
    }).content;
    assert.ok(
      !withoutSpk.includes("Prof. Lin") && !withoutSpk.includes("Alex"),
      `format ${format} should omit speakers when includeSpeakers=false`,
    );
  }

  // Verify JSON structure specifically
  const jsonWith = JSON.parse(
    client.buildClassroomExport(speakerData, { format: "json", includeSpeakers: true }).content,
  );
  assert.deepEqual(jsonWith.speaker_labels, {
    speaker_1: "Prof. Lin",
    speaker_2: "Alex",
  });
  assert.equal(jsonWith.transcript[0].speaker, "speaker_1");
  assert.equal(jsonWith.transcript[0].speaker_name, "Prof. Lin");

  const jsonWithout = JSON.parse(
    client.buildClassroomExport(speakerData, { format: "json", includeSpeakers: false }).content,
  );
  assert.equal("speaker" in jsonWithout.transcript[0], false);
  assert.equal("speaker_name" in jsonWithout.transcript[0], false);

  // Verify VTT speaker prefix
  const vttWith = client.buildClassroomExport(speakerData, {
    format: "vtt",
    includeSpeakers: true,
  }).content;
  assert.match(vttWith, /Prof\. Lin: Today we cover transformers\./);

  // Legacy classroom without speakers has no empty speaker prefixes/columns
  const legacyData = {
    classroom: {
      id: "cls-legacy",
      title: "Legacy Class",
      created_at: "2026-01-01T00:00:00Z",
      notes: "",
      revision: 0,
    },
    segments: [
      {
        id: "l1",
        offset_ms: 0,
        english: "Plain legacy line.",
        chinese: "旧课堂文本。",
        translation_group: [],
      },
    ],
    analyses: [],
  };
  const speakerCsv = client.buildClassroomExport(speakerData, {
    format: "csv",
    includeSpeakers: true,
  }).content;
  assert.equal(
    speakerCsv.split("\n")[0],
    "section,timestamp,offset_ms,speaker,english,chinese,title,content",
  );
  const legacyCsv = client.buildClassroomExport(legacyData, { format: "csv" }).content;
  assert.equal(
    legacyCsv.split("\n")[0],
    "section,timestamp,offset_ms,english,chinese,title,content",
  );
  const legacyTxt = client.buildClassroomExport(legacyData, { format: "txt" }).content;
  assert.doesNotMatch(legacyTxt, /\[\]/);
  const legacyHtml = client.buildClassroomExport(legacyData, { format: "html" }).content;
  assert.doesNotMatch(legacyHtml, /class="speaker"/);
});

test("refineTranslations returns HTTP 409 (not 400) on stale expected[i].speaker and preserves compatibility when speaker is omitted", async () => {
  const { store } = await loadModules();
  const sqlite = new DatabaseSync(":memory:");
  await applyMigrations(sqlite);
  activeDb = createD1Adapter(sqlite);

  try {
    const owner = "u-stale-speaker";
    const room = await store.createClassroom(owner, "Stale Speaker Refine");
    const s1 = crypto.randomUUID();
    const s2 = crypto.randomUUID();
    await store.saveSegments(owner, room.id, [
      {
        id: s1,
        offset_ms: 1000,
        english: "Alpha starts here",
        chinese: "阿尔法开始",
        translation_group: [],
        speaker: "speaker_1",
      },
      {
        id: s2,
        offset_ms: 2000,
        english: "and continues here.",
        chinese: "并在这里继续。",
        translation_group: [],
        speaker: "speaker_1",
      },
    ]);

    // User reassigns s2 to speaker_2 before /refine arrives.
    await store.updateSegment(owner, room.id, s2, { speaker: "speaker_2" });

    // Updated client sends expected[i].speaker = "speaker_1" for both -> must get HTTP 409, NOT HTTP 400!
    await assert.rejects(
      () =>
        store.refineTranslations(
          owner,
          room.id,
          [
            {
              id: s1,
              english: "Alpha starts here",
              chinese: "阿尔法开始",
              translation_group: [],
              speaker: "speaker_1",
            },
            {
              id: s2,
              english: "and continues here.",
              chinese: "并在这里继续。",
              translation_group: [],
              speaker: "speaker_1",
            },
          ],
          [{ ids: [s1, s2], translation: "不应合并的跨发言人译文。" }],
        ),
      (err) => err?.status === 409,
    );

    // Same-speaker refinement with matching expected[i].speaker succeeds.
    const refined = await store.refineTranslations(
      owner,
      room.id,
      [
        {
          id: s1,
          english: "Alpha starts here",
          chinese: "阿尔法开始",
          translation_group: [],
          speaker: "speaker_1",
        },
        {
          id: s2,
          english: "and continues here.",
          chinese: "并在这里继续。",
          translation_group: [],
          speaker: "speaker_2",
        },
      ],
      [
        { ids: [s1], translation: "阿尔法开始。" },
        { ids: [s2], translation: "并在这里继续。" },
      ],
    );
    assert.equal(refined.saved, 2);

    // Older client omitting expected[i].speaker still works for valid same-speaker groups.
    const legacyRefined = await store.refineTranslations(
      owner,
      room.id,
      [
        {
          id: s1,
          english: "Alpha starts here",
          chinese: "阿尔法开始。",
          translation_group: [s1],
        },
      ],
      [{ ids: [s1], translation: "阿尔法从这里开始。" }],
    );
    assert.equal(legacyRefined.saved, 1);
  } finally {
    sqlite.close();
  }
});

test("saveNotes and saveSpeakerLabels succeed concurrently from the same initial state without HTTP 409 while still detecting same-domain conflicts", async () => {
  const { store } = await loadModules();
  const sqlite = new DatabaseSync(":memory:");
  await applyMigrations(sqlite);
  activeDb = createD1Adapter(sqlite);

  try {
    const owner = "u-decouple";
    const room = await store.createClassroom(owner, "Concurrent Edits");
    assert.equal(room.revision, 0);
    assert.equal(room.speaker_labels_revision, 0);

    // Concurrent writes from the exact same initial classroom state (revision=0, speaker_labels_revision=0)
    const [afterNotes, afterSpeakers] = await Promise.all([
      store.saveNotes(owner, room.id, "Live lecture notes v1", room.revision),
      store.saveSpeakerLabels(
        owner,
        room.id,
        { speaker_1: "Prof. Ada" },
        room.speaker_labels_revision,
      ),
    ]);

    assert.equal(afterNotes.revision, 1);
    assert.equal(afterSpeakers.speaker_labels_revision, 1);

    const latest = await store.readClassroom(owner, room.id);
    assert.equal(latest.classroom.notes, "Live lecture notes v1");
    assert.deepEqual(latest.classroom.speaker_labels, {
      speaker_1: "Prof. Ada",
    });
    assert.equal(latest.classroom.revision, 1);
    assert.equal(latest.classroom.speaker_labels_revision, 1);

    // Same-domain conflict detection still works independently for notes and speaker labels
    await assert.rejects(
      () => store.saveNotes(owner, room.id, "Stale notes", 0),
      (err) => err?.status === 409,
    );
    await assert.rejects(
      () => store.saveSpeakerLabels(owner, room.id, { speaker_1: "Stale" }, 0),
      (err) => err?.status === 409,
    );
  } finally {
    sqlite.close();
  }
});

test("use-classroom.ts and refine route wire journaled speaker edits, retryOnConflict, 5xx re-queue, unload/transition guards, and speaker-aware refine", async () => {
  const [hookSrc, refineRouteSrc] = await Promise.all([
    readFile(path.join(root, "hooks/use-classroom.ts"), "utf8"),
    readFile(path.join(root, "app/api/classrooms/[id]/refine/route.ts"), "utf8"),
  ]);

  // Refine route accepts optional speaker on expected items.
  assert.match(refineRouteSrc, /speaker:\s*z\.string\(\)\.regex\(SPEAKER_ID_RE\)\.nullable\(\)\.optional\(\)/);

  // hydrateJournal loads pending speakers and applyClassroomData overlays them.
  assert.match(hookSrc, /journal\.listAllPendingSpeakers\(\)/);
  assert.match(hookSrc, /applyPendingSpeakerEdits\(mergedBase,\s*pendingSpeakers\)/);

  // assignSegmentSpeaker invalidates FastTranslator speakers, journals before dispatch, and passes retryOnConflict: true.
  const assignIdx = hookSrc.indexOf("const assignSegmentSpeaker = useCallback(");
  const renameIdx = hookSrc.indexOf("const renameSpeakerLabel = useCallback(");
  const assignSlice = hookSrc.slice(assignIdx, renameIdx);
  assert.match(assignSlice, /semantic\.current\.invalidateSpeakers\?\.\(targetIds\)/);
  assert.match(assignSlice, /putPendingSpeaker\(pendingEntry\)/);
  assert.match(assignSlice, /retryOnConflict:\s*true/);
  assert.ok(
    assignSlice.indexOf("putPendingSpeaker(pendingEntry)") <
      assignSlice.indexOf("launchSpeakerPatch("),
    "putPendingSpeaker must execute before launchSpeakerPatch",
  );

  // drainAllSaves returns false if speaker flush fails or speaker edits remain pending/in-flight.
  const drainIdx = hookSrc.indexOf("const drainAllSaves = useCallback(");
  const drainSlice = hookSrc.slice(drainIdx, drainIdx + 500);
  assert.match(drainSlice, /const speakersOk = await flushPendingSpeakerAssignmentsRef\.current\(\)/);
  assert.match(drainSlice, /pendingSpeakerAssignmentsRef\.current\.size === 0/);
  assert.match(drainSlice, /speakerPatchInFlightRef\.current\.size === 0/);

  // 4-second interval and online listener retry pending speaker assignments.
  const timerIdx = hookSrc.indexOf("const timer = setInterval(");
  const timerSlice = hookSrc.slice(timerIdx, timerIdx + 600);
  assert.match(timerSlice, /void flushPendingSpeakerAssignmentsRef\.current\(\)/);

  // beforeunload and hasClassroomTransitionBlocker both check pendingSpeakerAssignmentsRef and speakerPatchInFlightRef.
  const unloadIdx = hookSrc.indexOf("const unload = (e: BeforeUnloadEvent)");
  const unloadSlice = hookSrc.slice(unloadIdx, unloadIdx + 400);
  assert.match(unloadSlice, /pendingSpeakerAssignmentsRef\.current\.size/);
  assert.match(unloadSlice, /speakerPatchInFlightRef\.current\.size/);

  const blockerIdx = hookSrc.indexOf("function hasClassroomTransitionBlocker(");
  const blockerSlice = hookSrc.slice(blockerIdx, blockerIdx + 450);
  assert.match(blockerSlice, /hasActiveClassroomPendingSpeakerEdits\(\)/);
  const scopedHelperIdx = hookSrc.indexOf("function hasActiveClassroomPendingSpeakerEdits(");
  assert.ok(scopedHelperIdx !== -1, "hasActiveClassroomPendingSpeakerEdits helper must exist");
  const scopedHelperSlice = hookSrc.slice(scopedHelperIdx, scopedHelperIdx + 500);
  assert.match(scopedHelperSlice, /entry\.classroomId === activeId/);
  assert.match(scopedHelperSlice, /inFlightSpeakerTargetsRef\.current/);
});

test("unmigrated 0012 database without speaker_labels_revision reads classrooms and updates speaker_labels cleanly via schema fallback", async () => {
  const { store } = await loadModules();
  const sqlite = new DatabaseSync(":memory:");
  await applyMigrations(sqlite, "0012_retired_segments.sql");
  activeDb = createD1Adapter(sqlite);

  try {
    const owner = "u-legacy-0012";
    const room = await store.createClassroom(owner, "Pre-0013 Classroom");
    await store.saveSegments(owner, room.id, [
      {
        id: "seg-1",
        offset_ms: 500,
        english: "Hello from 0012.",
        chinese: "来自 0012 的问候。",
        translation_group: [],
        speaker: "speaker_1",
      },
    ]);

    // Reading classroom and transcript for summary works without crashing and retains speaker_labels + speaker
    const loaded = await store.readClassroom(owner, room.id);
    assert.equal(loaded.classroom.id, room.id);
    assert.deepEqual(loaded.classroom.speaker_labels, {});
    assert.equal(loaded.classroom.speaker_labels_revision, undefined);
    assert.equal(loaded.segments[0].speaker, "speaker_1");

    const forSummary = await store.readClassroomTranscriptForSummary(
      owner,
      room.id,
    );
    assert.equal(forSummary.classroom.id, room.id);
    assert.equal(forSummary.segments[0].speaker, "speaker_1");

    // Updating speaker_labels on an unmigrated 0012 DB succeeds without incrementing notes revision
    const updated = await store.saveSpeakerLabels(
      owner,
      room.id,
      { speaker_1: "Dr. Chen" },
      0,
    );
    assert.deepEqual(updated.speaker_labels, { speaker_1: "Dr. Chen" });
    assert.equal(updated.revision, 0);
  } finally {
    sqlite.close();
  }
});

test("SpeakerLabelRenameQueue serializes overlapping renames across live and archive state without rewinding revision or segments_revision", async () => {
  const { store, types } = await loadModules();
  const sqlite = new DatabaseSync(":memory:");
  await applyMigrations(sqlite);
  activeDb = createD1Adapter(sqlite);

  try {
    const owner = "u-queue";
    const room = await store.createClassroom(owner, "Rapid Renames");
    const segId = crypto.randomUUID();
    await store.saveSegments(owner, room.id, [
      {
        id: segId,
        offset_ms: 1000,
        english: "Testing overlapping speaker renames.",
        chinese: "测试重叠发言人重命名。",
        translation_group: [],
        speaker: "speaker_1",
      },
    ]);

    let localClassroom = (await store.readClassroom(owner, room.id)).classroom;
    const queue = new types.SpeakerLabelRenameQueue();
    const sentRevisions = [];
    const errors = [];

    // Defer the first PATCH so the second rename overlaps before the first resolves
    let releaseFirstPatch;
    let patchCount = 0;
    const sendPatch = async (id, speakerLabels, speakerLabelsRevision) => {
      sentRevisions.push(speakerLabelsRevision);
      patchCount++;
      if (patchCount === 1) {
        await new Promise((resolve) => {
          releaseFirstPatch = resolve;
        });
      }
      return store.saveSpeakerLabels(
        owner,
        id,
        speakerLabels,
        speakerLabelsRevision,
      );
    };

    const applyUpdate = (id, update) => {
      if (localClassroom.id !== id) return;
      localClassroom = {
        ...localClassroom,
        speaker_labels: update.speaker_labels,
        ...(update.speaker_labels_revision !== undefined
          ? { speaker_labels_revision: update.speaker_labels_revision }
          : {}),
      };
    };

    const p1 = queue.enqueue({
      classroomId: room.id,
      speakerId: "speaker_1",
      displayName: "Prof. Lin",
      getClassroom: () => localClassroom,
      sendPatch,
      applyUpdate,
      onError: (e) => errors.push(e),
    });

    // Immediately fire second rename before first PATCH finishes
    const p2 = queue.enqueue({
      classroomId: room.id,
      speakerId: "speaker_2",
      displayName: "TA Alex",
      getClassroom: () => localClassroom,
      sendPatch,
      applyUpdate,
      onError: (e) => errors.push(e),
    });

    // Both optimistic labels should already be visible locally
    assert.deepEqual(localClassroom.speaker_labels, {
      speaker_1: "Prof. Lin",
      speaker_2: "TA Alex",
    });

    // Concurrently save notes and update segment while PATCH #1 is in flight
    const savedNotes = await store.saveNotes(
      owner,
      room.id,
      "Concurrent notes during rename",
      localClassroom.revision,
    );
    localClassroom = {
      ...localClassroom,
      notes: savedNotes.notes,
      revision: savedNotes.revision,
    };
    const segPatch = await store.updateSegment(owner, room.id, segId, {
      english: "Updated segment text.",
      chinese: "更新后的片段译文。",
      expected_segments_revision: localClassroom.segments_revision,
    });
    localClassroom = {
      ...localClassroom,
      segments_revision: segPatch.segments_revision,
    };

    // Release first PATCH and wait for both queued renames to settle
    releaseFirstPatch();
    await Promise.all([p1, p2]);

    assert.equal(errors.length, 0);
    assert.deepEqual(sentRevisions, [0, 1]);
    assert.deepEqual(localClassroom.speaker_labels, {
      speaker_1: "Prof. Lin",
      speaker_2: "TA Alex",
    });
    assert.equal(localClassroom.speaker_labels_revision, 2);
    // Neither revision, segments_revision, nor notes were rewound
    assert.equal(localClassroom.revision, 1);
    assert.equal(localClassroom.segments_revision, segPatch.segments_revision);
    assert.equal(localClassroom.notes, "Concurrent notes during rename");

    const fromDb = await store.readClassroom(owner, room.id);
    assert.deepEqual(fromDb.classroom.speaker_labels, {
      speaker_1: "Prof. Lin",
      speaker_2: "TA Alex",
    });
    assert.equal(fromDb.classroom.speaker_labels_revision, 2);
  } finally {
    sqlite.close();
  }
});

test("failed speaker rename rolls back only the failed speakerId key, preserves concurrent notes/segments revisions, and respects newer local edits", async () => {
  const { store, types } = await loadModules();
  const sqlite = new DatabaseSync(":memory:");
  await applyMigrations(sqlite);
  activeDb = createD1Adapter(sqlite);

  try {
    const owner = "u-rollback";
    const room = await store.createClassroom(owner, "Targeted Rollback");
    const segId = crypto.randomUUID();
    await store.saveSegments(owner, room.id, [
      {
        id: segId,
        offset_ms: 1000,
        english: "Original transcript line.",
        chinese: "原始转写行。",
        translation_group: [],
        speaker: "speaker_1",
      },
    ]);
    await store.saveSpeakerLabels(owner, room.id, { speaker_1: "Prof. Original" }, 0);

    let localClassroom = (await store.readClassroom(owner, room.id)).classroom;
    const queue = new types.SpeakerLabelRenameQueue();
    const errors = [];

    const applyUpdate = (id, update) => {
      if (localClassroom.id !== id) return;
      localClassroom = {
        ...localClassroom,
        speaker_labels: update.speaker_labels,
        ...(update.speaker_labels_revision !== undefined
          ? { speaker_labels_revision: update.speaker_labels_revision }
          : {}),
      };
    };

    // Case 1: Single failed rename while concurrent notes + segment saves complete
    let rejectRename;
    const failedTask = queue.enqueue({
      classroomId: room.id,
      speakerId: "speaker_1",
      displayName: "Transient Bad Name",
      getClassroom: () => localClassroom,
      sendPatch: () =>
        new Promise((_, reject) => {
          rejectRename = reject;
        }),
      applyUpdate,
      onError: (e) => errors.push(e),
    });

    // While rename is in flight, notes and segment updates complete
    const notesRes = await store.saveNotes(
      owner,
      room.id,
      "Important live notes",
      localClassroom.revision,
    );
    localClassroom = {
      ...localClassroom,
      notes: notesRes.notes,
      revision: notesRes.revision,
    };

    const segRes1 = await store.updateSegment(owner, room.id, segId, {
      english: "Edited line v1.",
      chinese: "编辑后的转写行 v1。",
      expected_segments_revision: localClassroom.segments_revision,
    });
    localClassroom = {
      ...localClassroom,
      segments_revision: segRes1.segments_revision,
    };

    // Now fail the speaker rename
    rejectRename(new Error("Simulated 500 server error"));
    await failedTask;

    assert.equal(errors.length, 1);
    assert.deepEqual(localClassroom.speaker_labels, {
      speaker_1: "Prof. Original",
    });
    assert.equal(localClassroom.notes, "Important live notes");
    assert.equal(localClassroom.revision, 1);
    assert.equal(localClassroom.segments_revision, segRes1.segments_revision);

    // Subsequent updateSegment and saveNotes succeed because revisions were not rewound
    const segRes2 = await store.updateSegment(owner, room.id, segId, {
      english: "Edited line v2.",
      chinese: "编辑后的转写行 v2。",
      expected_segments_revision: localClassroom.segments_revision,
    });
    assert.equal(segRes2.segments_revision, segRes1.segments_revision + 1);
    const notesRes2 = await store.saveNotes(
      owner,
      room.id,
      "Important live notes v2",
      localClassroom.revision,
    );
    assert.equal(notesRes2.revision, 2);
    localClassroom = {
      ...localClassroom,
      notes: notesRes2.notes,
      revision: notesRes2.revision,
      segments_revision: segRes2.segments_revision,
    };

    // Case 2: Superseded key is NOT rolled back when an earlier rename for the same speakerId fails
    let failFirst;
    const supersededTask1 = queue.enqueue({
      classroomId: room.id,
      speakerId: "speaker_1",
      displayName: "Draft 1",
      getClassroom: () => localClassroom,
      sendPatch: () =>
        new Promise((_, reject) => {
          failFirst = reject;
        }),
      applyUpdate,
      onError: (e) => errors.push(e),
    });

    const supersededTask2 = queue.enqueue({
      classroomId: room.id,
      speakerId: "speaker_1",
      displayName: "Final Prof",
      getClassroom: () => localClassroom,
      sendPatch: (id, labels, rev) =>
        store.saveSpeakerLabels(owner, id, labels, rev),
      applyUpdate,
      onError: (e) => errors.push(e),
    });

    await Promise.resolve();
    await Promise.resolve();
    failFirst(new Error("First attempt failed"));
    await supersededTask1;
    // Must NOT revert to "Prof. Original" because "Final Prof" superseded it
    assert.equal(localClassroom.speaker_labels.speaker_1, "Final Prof");

    await supersededTask2;
    assert.equal(localClassroom.speaker_labels.speaker_1, "Final Prof");
    assert.equal(localClassroom.speaker_labels_revision, 2);
  } finally {
    sqlite.close();
  }
});

test("live and archive speaker rename handlers do not call syncNotesFromServer or overwrite classroom with stale snapshot", async () => {
  const [liveSrc, archiveSrc] = await Promise.all([
    readFile(path.join(root, "hooks/use-classroom.ts"), "utf8"),
    readFile(path.join(root, "app/records/[id]/page.tsx"), "utf8"),
  ]);

  const liveRenameStart = liveSrc.indexOf("const renameSpeakerLabel = useCallback(");
  const liveRenameEnd = liveSrc.indexOf("return {", liveRenameStart);
  assert.ok(liveRenameStart > 0 && liveRenameEnd > liveRenameStart);
  const liveRenameBlock = liveSrc.slice(liveRenameStart, liveRenameEnd);
  assert.doesNotMatch(liveRenameBlock, /syncNotesFromServer/);
  assert.match(liveRenameBlock, /speaker_labels_revision/);

  const archiveRenameStart = archiveSrc.indexOf(
    "const handleRenameSpeaker = useCallback(",
  );
  const archiveRenameEnd = archiveSrc.indexOf(
    "const handleApplySegmentOptimistic",
    archiveRenameStart,
  );
  assert.ok(archiveRenameStart > 0 && archiveRenameEnd > archiveRenameStart);
  const archiveRenameBlock = archiveSrc.slice(
    archiveRenameStart,
    archiveRenameEnd,
  );
  assert.doesNotMatch(archiveRenameBlock, /syncNotesFromServer/);
  assert.doesNotMatch(archiveRenameBlock, /revisionRef\.current\s*=/);
  assert.match(archiveRenameBlock, /speaker_labels_revision/);
});

test("readClassroomPoll detects speaker_labels_revision changes and falls back cleanly on unmigrated 0012 DBs", async () => {
  const { store } = await loadModules();
  const sqlite = new DatabaseSync(":memory:");
  await applyMigrations(sqlite);
  activeDb = createD1Adapter(sqlite);

  try {
    const owner = "u-poll-speakers";
    const room = await store.createClassroom(owner, "Poll Speaker Labels");
    const initial = await store.readClassroom(owner, room.id, 0, 0);

    const unchangedBefore = await store.readClassroomPoll(owner, room.id, {
      revision: initial.classroom.revision,
      segmentsRevision: initial.classroom.segments_revision ?? 0,
      speakerLabelsRevision: initial.classroom.speaker_labels_revision ?? 0,
      analysisCount: 0,
      latestAnalysisId: "",
    });
    assert.deepEqual(unchangedBefore, { unchanged: true });

    // Another tab renames a speaker, bumping only speaker_labels_revision (notes revision stays 0)
    await store.saveSpeakerLabels(owner, room.id, { speaker_1: "Dr. Lin" }, 0);

    const changedPoll = await store.readClassroomPoll(owner, room.id, {
      revision: initial.classroom.revision,
      segmentsRevision: initial.classroom.segments_revision ?? 0,
      speakerLabelsRevision: 0,
      analysisCount: 0,
      latestAnalysisId: "",
    });
    assert.equal("unchanged" in changedPoll, false);
    assert.equal(changedPoll.classroom.speaker_labels_revision, 1);
    assert.deepEqual(changedPoll.classroom.speaker_labels, {
      speaker_1: "Dr. Lin",
    });

    // Once client updates known.speakerLabelsRevision to 1, poll returns unchanged again
    const unchangedAfter = await store.readClassroomPoll(owner, room.id, {
      revision: changedPoll.classroom.revision,
      segmentsRevision: changedPoll.classroom.segments_revision ?? 0,
      speakerLabelsRevision: changedPoll.classroom.speaker_labels_revision ?? 0,
      analysisCount: 0,
      latestAnalysisId: "",
    });
    assert.deepEqual(unchangedAfter, { unchanged: true });
  } finally {
    sqlite.close();
  }

  // Unmigrated 0012 DB without speaker_labels_revision column must not crash in readClassroomPoll
  const legacySqlite = new DatabaseSync(":memory:");
  await applyMigrations(legacySqlite, "0012");
  activeDb = createD1Adapter(legacySqlite);
  try {
    const owner = "u-poll-legacy";
    const room = await store.createClassroom(owner, "Legacy Poll");
    const poll = await store.readClassroomPoll(owner, room.id, {
      revision: room.revision,
      segmentsRevision: room.segments_revision ?? 0,
      speakerLabelsRevision: 0,
      analysisCount: 0,
      latestAnalysisId: "",
    });
    assert.deepEqual(poll, { unchanged: true });
  } finally {
    legacySqlite.close();
  }
});

test("SpeakerLabelRenameQueue recovers from cross-tab HTTP 409 by refreshing latest speaker_labels and revision so retries and queued edits succeed", async () => {
  const { store, types } = await loadModules();
  const sqlite = new DatabaseSync(":memory:");
  await applyMigrations(sqlite);
  activeDb = createD1Adapter(sqlite);

  try {
    const owner = "u-409-recover";
    const room = await store.createClassroom(owner, "Cross-Tab 409 Recovery");
    let tabAClassroom = (await store.readClassroom(owner, room.id)).classroom;

    // Tab B renames speaker_2 on the server, bumping speaker_labels_revision 0 -> 1
    const tabBSaved = await store.saveSpeakerLabels(
      owner,
      room.id,
      { speaker_2: "Prof. Lee" },
      0,
    );
    assert.equal(tabBSaved.speaker_labels_revision, 1);

    const queue = new types.SpeakerLabelRenameQueue();
    const errors = [];
    let refreshCount = 0;

    const applyUpdate = (id, update) => {
      if (tabAClassroom.id !== id) return;
      tabAClassroom = {
        ...tabAClassroom,
        speaker_labels: update.speaker_labels,
        ...(update.speaker_labels_revision !== undefined
          ? { speaker_labels_revision: update.speaker_labels_revision }
          : {}),
      };
    };

    const refreshLatest = async (id) => {
      refreshCount++;
      const fresh = await store.readClassroom(owner, id, 0, 0);
      return fresh.classroom;
    };

    // Tab A attempts to rename speaker_1 with stale revision 0 -> gets 409 -> refreshes to rev 1
    await queue.enqueue({
      classroomId: room.id,
      speakerId: "speaker_1",
      displayName: "Alice",
      getClassroom: () => tabAClassroom,
      sendPatch: (id, labels, rev) =>
        store.saveSpeakerLabels(owner, id, labels, rev),
      refreshLatest,
      applyUpdate,
      onError: (e) => errors.push(e),
    });

    assert.equal(errors.length, 1);
    assert.equal(errors[0].status, 409);
    assert.equal(refreshCount, 1);
    assert.equal(tabAClassroom.speaker_labels_revision, 1);
    assert.deepEqual(tabAClassroom.speaker_labels, {
      speaker_2: "Prof. Lee",
    });

    // Immediate retry from Tab A now uses refreshed revision 1 and preserves Tab B's label
    await queue.enqueue({
      classroomId: room.id,
      speakerId: "speaker_1",
      displayName: "Alice",
      getClassroom: () => tabAClassroom,
      sendPatch: (id, labels, rev) =>
        store.saveSpeakerLabels(owner, id, labels, rev),
      refreshLatest,
      applyUpdate,
      onError: (e) => errors.push(e),
    });

    assert.equal(errors.length, 1);
    assert.equal(tabAClassroom.speaker_labels_revision, 2);
    assert.deepEqual(tabAClassroom.speaker_labels, {
      speaker_1: "Alice",
      speaker_2: "Prof. Lee",
    });

    // Another tab bumps revision 2 -> 3; Tab A queues two overlapping renames where first hits 409
    await store.saveSpeakerLabels(
      owner,
      room.id,
      { speaker_1: "Alice", speaker_2: "Prof. Lee", speaker_3: "Guest" },
      2,
    );
    const p1 = queue.enqueue({
      classroomId: room.id,
      speakerId: "speaker_1",
      displayName: "Alice v2",
      getClassroom: () => tabAClassroom,
      sendPatch: (id, labels, rev) =>
        store.saveSpeakerLabels(owner, id, labels, rev),
      refreshLatest,
      applyUpdate,
      onError: (e) => errors.push(e),
    });
    const p2 = queue.enqueue({
      classroomId: room.id,
      speakerId: "speaker_4",
      displayName: "TA Kim",
      getClassroom: () => tabAClassroom,
      sendPatch: (id, labels, rev) =>
        store.saveSpeakerLabels(owner, id, labels, rev),
      refreshLatest,
      applyUpdate,
      onError: (e) => errors.push(e),
    });
    await Promise.all([p1, p2]);

    // p1 hit 409 and refreshed to rev 3; p2 automatically succeeded against rev 3 -> rev 4
    assert.equal(errors.length, 2);
    assert.equal(tabAClassroom.speaker_labels_revision, 4);
    assert.deepEqual(tabAClassroom.speaker_labels, {
      speaker_1: "Alice",
      speaker_2: "Prof. Lee",
      speaker_3: "Guest",
      speaker_4: "TA Kim",
    });
  } finally {
    sqlite.close();
  }
});

test("SpeakerLabelRenameQueue propagates rejection to callers when rejectOnError is true without deadlocking subsequent queued renames", async () => {
  const { store, types } = await loadModules();
  const sqlite = new DatabaseSync(":memory:");
  await applyMigrations(sqlite);
  activeDb = createD1Adapter(sqlite);

  try {
    const owner = "user-queue-reject";
    const room = await store.createClassroom(owner, "Queue Reject Room");
    let localClassroom = (await store.readClassroom(owner, room.id)).classroom;
    const queue = new types.SpeakerLabelRenameQueue();
    const reportedErrors = [];

    const applyUpdate = (id, update) => {
      if (localClassroom.id !== id) return;
      localClassroom = {
        ...localClassroom,
        speaker_labels: update.speaker_labels,
        ...(update.speaker_labels_revision !== undefined
          ? { speaker_labels_revision: update.speaker_labels_revision }
          : {}),
      };
    };

    const serverError = Object.assign(new Error("Internal Server Error"), {
      status: 500,
    });
    const failedPromise = queue.enqueue({
      classroomId: room.id,
      speakerId: "speaker_1",
      displayName: "Dr. Chen",
      getClassroom: () => localClassroom,
      sendPatch: async () => {
        throw serverError;
      },
      applyUpdate,
      onError: (e) => reportedErrors.push(e),
      rejectOnError: true,
    });

    const retryPromise = queue.enqueue({
      classroomId: room.id,
      speakerId: "speaker_2",
      displayName: "TA Wang",
      getClassroom: () => localClassroom,
      sendPatch: (id, labels, rev) =>
        store.saveSpeakerLabels(owner, id, labels, rev),
      applyUpdate,
      onError: (e) => reportedErrors.push(e),
      rejectOnError: true,
    });

    await assert.rejects(failedPromise, (err) => err === serverError);
    await retryPromise;

    assert.equal(reportedErrors.length, 1);
    assert.equal(reportedErrors[0], serverError);
    assert.equal(localClassroom.speaker_labels_revision, 1);
    assert.deepEqual(localClassroom.speaker_labels, {
      speaker_2: "TA Wang",
    });
    assert.equal(queue.hasPending(room.id), false);

    // Follow-up retry for speaker_1 after failure also succeeds
    await queue.enqueue({
      classroomId: room.id,
      speakerId: "speaker_1",
      displayName: "Dr. Chen",
      getClassroom: () => localClassroom,
      sendPatch: (id, labels, rev) =>
        store.saveSpeakerLabels(owner, id, labels, rev),
      applyUpdate,
      onError: (e) => reportedErrors.push(e),
      rejectOnError: true,
    });
    assert.equal(localClassroom.speaker_labels_revision, 2);
    assert.deepEqual(localClassroom.speaker_labels, {
      speaker_1: "Dr. Chen",
      speaker_2: "TA Wang",
    });
  } finally {
    sqlite.close();
  }
});

test("onConflictLoaded preserves in-flight optimistic speaker renames and records page keeps setData updaters pure", async () => {
  const { types } = await loadModules();
  const localClassroom = {
    id: "room-1",
    title: "Lecture 1",
    created_at: "2026-01-01T00:00:00.000Z",
    notes: "Local draft",
    revision: 1,
    segments_revision: 5,
    speaker_labels: { speaker_1: "Optimistic Prof" },
    speaker_labels_revision: 1,
  };
  const serverLatest = {
    id: "room-1",
    title: "Lecture 1",
    created_at: "2026-01-01T00:00:00.000Z",
    notes: "Server notes from conflict",
    revision: 2,
    segments_revision: 3,
    speaker_labels: { speaker_1: "Old Server Prof" },
    speaker_labels_revision: 1,
  };

  // When a speaker rename is in flight (hasPending = true), optimistic speaker_labels must be preserved
  const mergedWhilePending = types.mergeClassroomPreservingSpeakers(
    localClassroom,
    serverLatest,
    true,
  );
  assert.deepEqual(mergedWhilePending.speaker_labels, {
    speaker_1: "Optimistic Prof",
  });
  assert.equal(mergedWhilePending.notes, "Server notes from conflict");
  assert.equal(mergedWhilePending.revision, 2);
  assert.equal(mergedWhilePending.segments_revision, 5);

  // When idle (hasPending = false) and server has newer revision, server speaker_labels are adopted
  const mergedWhenIdle = types.mergeClassroomPreservingSpeakers(
    localClassroom,
    { ...serverLatest, speaker_labels_revision: 2 },
    false,
  );
  assert.deepEqual(mergedWhenIdle.speaker_labels, {
    speaker_1: "Old Server Prof",
  });
  assert.equal(mergedWhenIdle.speaker_labels_revision, 2);

  // Structural verification of hooks/use-classroom.ts and app/records/[id]/page.tsx
  const [liveSrc, archiveSrc] = await Promise.all([
    readFile(path.join(root, "hooks/use-classroom.ts"), "utf8"),
    readFile(path.join(root, "app/records/[id]/page.tsx"), "utf8"),
  ]);

  // Both onConflictLoaded handlers must check hasPending and merge speakers safely
  const liveConflictStart = liveSrc.indexOf("onConflictLoaded:");
  const liveConflictBlock = liveSrc.slice(
    liveConflictStart,
    liveSrc.indexOf("});", liveConflictStart),
  );
  assert.match(liveConflictBlock, /hasPending/);
  assert.match(liveConflictBlock, /mergeClassroomPreservingSpeakers/);

  const archiveNotesStart = archiveSrc.indexOf("const notes = useNotesAutosave({");
  const archiveNotesEnd = archiveSrc.indexOf("const {", archiveNotesStart);
  const archiveNotesBlock = archiveSrc.slice(archiveNotesStart, archiveNotesEnd);
  const archiveConflictBlock = archiveNotesBlock.slice(
    archiveNotesBlock.indexOf("onConflictLoaded:"),
  );
  assert.match(archiveConflictBlock, /hasPending/);
  assert.match(archiveConflictBlock, /mergeClassroomPreservingSpeakers/);

  // No ref mutations or syncClassroom side effects inside setData((prev) => ...) updaters
  for (const snippet of [
    archiveNotesBlock,
    archiveSrc.slice(
      archiveSrc.indexOf("onRenamed={(updated) => {"),
      archiveSrc.indexOf("<h1>{data.classroom.title}</h1>"),
    ),
  ]) {
    const updaterMatches = snippet.match(/setData\(\(prev\)\s*=>\s*\{[\s\S]*?\}\);/g) ?? [];
    assert.ok(updaterMatches.length > 0, "expected setData updater blocks");
    for (const updater of updaterMatches) {
      assert.doesNotMatch(updater, /speakerLabelsRevisionRef\.current\s*=/);
      assert.doesNotMatch(updater, /syncClassroom\(/);
    }
  }

  // Live polling must pass speakerLabelsRevision and handle speaker_labels_revision updates
  const pollStart = liveSrc.indexOf("return startClassroomPolling({");
  const pollEnd = liveSrc.indexOf("function hasActiveClassroomBlockingPendingSaves", pollStart);
  const pollBlock = liveSrc.slice(pollStart, pollEnd);
  assert.match(pollBlock, /speakerLabelsRevision:/);
  assert.match(pollBlock, /speaker_labels_revision/);
});

test("speaker ID contract is unified around lib/classroom-types.ts with no duplicate speaker regex", async () => {
  const [routeSrc, resilienceSrc, storeSrc] = await Promise.all([
    readFile(path.join(root, "app/api/gemini/transcribe/route.ts"), "utf8"),
    readFile(path.join(root, "lib/gemini-resilience.ts"), "utf8"),
    readFile(path.join(root, "lib/classroom-store.ts"), "utf8"),
  ]);

  assert.match(routeSrc, /import\s*\{[^}]*\bSPEAKER_ID_RE\b[^}]*\}\s*from\s*["']@\/lib\/classroom-types["']/);
  assert.doesNotMatch(routeSrc, /const\s+SPEAKER_ID_RE\s*=/);

  assert.match(resilienceSrc, /import\s*\{[^}]*\bnormalizeSpeakerId\b[^}]*\}\s*from\s*["']\.\/classroom-types["']/);
  assert.doesNotMatch(resilienceSrc, /DIARIZED_SPEAKER_ID_RE/);
  assert.doesNotMatch(resilienceSrc, /function\s+canonicalizeDiarizedSpeaker/);

  assert.match(storeSrc, /import\s*\{[^}]*\bSPEAKER_ID_RE\b[^}]*\}\s*from\s*["']\.\/classroom-types["']/s);
  assert.doesNotMatch(storeSrc, /const\s+SPEAKER_ID_RE\s*=/);
});

test("parseDiarizedTranscribeText and POST /api/gemini/transcribe round-trip _1 and -speaker_1 while rejecting malformed speaker IDs", async () => {
  const { resilience, transcribePost } = await loadModules();

  const parsed = resilience.parseDiarizedTranscribeText(
    JSON.stringify({
      turns: [
        { speaker: "_1", text: "Leading underscore speaker." },
        { speaker: "-speaker_1", text: "Leading hyphen speaker." },
        { speaker: "bad speaker!", text: "Invalid speaker token stripped." },
      ],
    }),
  );
  assert.deepEqual(parsed.turns, [
    { speaker: "_1", text: "Leading underscore speaker." },
    { speaker: "-speaker_1", text: "Leading hyphen speaker." },
    { text: "Invalid speaker token stripped." },
  ]);

  const origFetch = globalThis.fetch;
  const validAudio = "A".repeat(80);
  const capturedBodies = [];
  const makeRequest = (payload) =>
    new Request("http://127.0.0.1:5173/api/gemini/transcribe", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://127.0.0.1:5173",
        "oai-authenticated-user-id": "test-user",
        "x-gemini-key": "test-key",
      },
      body: JSON.stringify(payload),
    });

  try {
    globalThis.fetch = async (_url, init) => {
      capturedBodies.push(JSON.parse(init.body));
      return Response.json({
        candidates: [
          {
            finishReason: "STOP",
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    turns: [
                      { speaker: "_1", text: "Second chunk from underscore speaker." },
                      { speaker: "-speaker_1", text: "Second chunk from hyphen speaker." },
                    ],
                  }),
                },
              ],
            },
          },
        ],
      });
    };

    const okRes = await transcribePost(
      makeRequest({
        audio: validAudio,
        diarize: true,
        previousSpeakers: [
          { speaker: "_1", text: "First turn." },
          { speaker: "-speaker_1", text: "Second turn." },
        ],
      }),
    );
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json();
    assert.deepEqual(okBody.turns, [
      { speaker: "_1", text: "Second chunk from underscore speaker." },
      { speaker: "-speaker_1", text: "Second chunk from hyphen speaker." },
    ]);
    const sentPrompt = capturedBodies[0].contents[0].parts[0].text;
    assert.match(sentPrompt, /<previous_speakers>[\s\S]*_1: First turn\.[\s\S]*-speaker_1: Second turn\.[\s\S]*<\/previous_speakers>/);

    const badRes = await transcribePost(
      makeRequest({
        audio: validAudio,
        diarize: true,
        previousSpeakers: [{ speaker: "bad speaker!", text: "Should reject." }],
      }),
    );
    assert.equal(badRes.status, 400);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("GeminiChunks round-trips _1 and -speaker_1 via POST /api/gemini/transcribe, filters invalid speakers, and clears recentSpeakers on chunk failure", async () => {
  const { chunks: chunksMod, transcribePost } = await loadModules();
  const { GeminiChunks } = chunksMod;

  // Part 1: Round-trip _1 and -speaker_1 across consecutive chunks through real POST /api/gemini/transcribe
  const origFetch = globalThis.fetch;
  const upstreamCalls = [];
  const statuses = [];
  const emittedFinals = [];
  const errors = [];

  try {
    let callIdx = 0;
    globalThis.fetch = async (_url, init) => {
      upstreamCalls.push(JSON.parse(init.body));
      callIdx++;
      const payload =
        callIdx === 1
          ? {
              turns: [
                { speaker: "_1", text: "Alpha intro." },
                { speaker: "-speaker_1", text: "Beta reply." },
              ],
            }
          : {
              turns: [
                { speaker: "_1", text: "Alpha continuation." },
              ],
            };
      return Response.json({
        candidates: [
          {
            finishReason: "STOP",
            content: { parts: [{ text: JSON.stringify(payload) }] },
          },
        ],
      });
    };

    let micCb = null;
    const fakeMic = {
      setCallbacks(cb) {
        micCb = cb;
      },
      async flush() {},
      async release() {},
      getActiveDeviceId() {
        return "";
      },
    };

    const recorder = new GeminiChunks(
      {
        transcribe: async (audio, previousTranscript, previousSpeakers) => {
          const res = await transcribePost(
            new Request("http://127.0.0.1:5173/api/gemini/transcribe", {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Origin: "http://127.0.0.1:5173",
                "oai-authenticated-user-id": "test-user",
                "x-gemini-key": "test-key",
              },
              body: JSON.stringify({
                audio,
                diarize: true,
                ...(previousTranscript ? { previousTranscript } : {}),
                ...(previousSpeakers ? { previousSpeakers } : {}),
              }),
            }),
          );
          statuses.push(res.status);
          if (!res.ok) {
            const err = new Error(`HTTP ${res.status}`);
            err.status = res.status;
            throw err;
          }
          return res.json();
        },
        onFinal: (text, _at, speaker) => emittedFinals.push({ text, speaker }),
        onInterim: () => {},
        onState: () => {},
        onLevel: () => {},
        onError: (msg) => {
          if (msg) errors.push(msg);
        },
      },
      { maxAttempts: 1 },
    );

    recorder.startWithMic(fakeMic);
    const speechFrame = new Uint8Array(32000);
    const silenceFrame = new Uint8Array(24000);
    // Chunk 1
    micCb.onFrame(speechFrame, 0.5, 0.2);
    micCb.onFrame(silenceFrame, 0, 0);
    // Chunk 2
    micCb.onFrame(speechFrame, 0.5, 0.2);
    micCb.onFrame(silenceFrame, 0, 0);
    await recorder.stop();

    assert.deepEqual(statuses, [200, 200]);
    assert.deepEqual(errors, []);
    assert.deepEqual(emittedFinals, [
      { text: "Alpha intro.", speaker: "_1" },
      { text: "Beta reply.", speaker: "-speaker_1" },
      { text: "Alpha continuation.", speaker: "_1" },
    ]);
    assert.equal(upstreamCalls.length, 2);
    assert.match(
      upstreamCalls[1].contents[0].parts[0].text,
      /_1: Alpha intro\.[\s\S]*-speaker_1: Beta reply\./,
    );
  } finally {
    globalThis.fetch = origFetch;
  }

  // Part 2: Filter invalid speaker IDs out of outbound previousSpeakers and clear recentSpeakers on chunk failure
  const seenPrevSpeakers = [];
  const seenPrevTranscripts = [];
  const chunkErrors = [];
  let micCb2 = null;
  const fakeMic2 = {
    setCallbacks(cb) {
      micCb2 = cb;
    },
    async flush() {},
    async release() {},
    getActiveDeviceId() {
      return "";
    },
  };

  let chunkCall = 0;
  const recorder2 = new GeminiChunks(
    {
      transcribe: async (_audio, previousTranscript, previousSpeakers) => {
        seenPrevTranscripts.push(previousTranscript);
        seenPrevSpeakers.push(previousSpeakers ? [...previousSpeakers] : undefined);
        chunkCall++;
        if (chunkCall === 1) {
          return {
            text: "Valid and invalid speakers.",
            turns: [
              { speaker: "_1", text: "Valid turn." },
              { speaker: "bad speaker!", text: "Invalid speaker turn." },
            ],
          };
        }
        if (chunkCall === 2) {
          const err = new Error("HTTP 422 blocked");
          err.status = 422;
          throw err;
        }
        return {
          text: "Recovered chunk.",
          turns: [{ speaker: "speaker_2", text: "Recovered chunk." }],
        };
      },
      onFinal: () => {},
      onInterim: () => {},
      onState: () => {},
      onLevel: () => {},
      onError: (msg) => {
        if (msg) chunkErrors.push(msg);
      },
    },
    { maxAttempts: 1 },
  );

  recorder2.startWithMic(fakeMic2);
  const speechFrame = new Uint8Array(32000);
  const silenceFrame = new Uint8Array(24000);
  // Chunk 1: succeeds with one valid (_1) and one invalid ("bad speaker!") speaker
  micCb2.onFrame(speechFrame, 0.5, 0.2);
  micCb2.onFrame(silenceFrame, 0, 0);
  // Chunk 2: receives only valid speaker (_1), then fails with non-retryable 422
  micCb2.onFrame(speechFrame, 0.5, 0.2);
  micCb2.onFrame(silenceFrame, 0, 0);
  // Chunk 3: must receive undefined for both previousTranscript and previousSpeakers
  micCb2.onFrame(speechFrame, 0.5, 0.2);
  micCb2.onFrame(silenceFrame, 0, 0);
  await recorder2.stop();

  assert.equal(seenPrevSpeakers[0], undefined);
  assert.deepEqual(seenPrevSpeakers[1], [{ speaker: "_1", text: "Valid turn." }]);
  assert.equal(seenPrevTranscripts[2], undefined);
  assert.equal(seenPrevSpeakers[2], undefined);
  assert.equal(chunkErrors.length, 1);
});

test("transcribeMediaChunks completes multi-chunk imports with _1 and -speaker_1 via POST /api/gemini/transcribe and filters invalid speakers", async () => {
  const { media, transcribePost } = await loadModules();
  const origFetch = globalThis.fetch;
  const pcm = new Uint8Array(3200);
  const chunks = [
    { index: 0, total: 2, startSample: 0, endSample: 1600, offsetMs: 0, hasOverlap: false, pcm },
    { index: 1, total: 2, startSample: 1600, endSample: 3200, offsetMs: 17000, hasOverlap: false, pcm },
  ];

  // Part 1: End-to-end round-trip through real POST /api/gemini/transcribe
  const statuses = [];
  const emitted = [];
  try {
    let call = 0;
    globalThis.fetch = async () => {
      call++;
      const payload =
        call === 1
          ? {
              turns: [
                { speaker: "_1", text: "First imported turn." },
                { speaker: "-speaker_1", text: "Second imported turn." },
              ],
            }
          : {
              turns: [{ speaker: "_1", text: "Final imported turn." }],
            };
      return Response.json({
        candidates: [
          {
            finishReason: "STOP",
            content: { parts: [{ text: JSON.stringify(payload) }] },
          },
        ],
      });
    };

    const summary = await media.transcribeMediaChunks({
      chunks,
      transcribe: async (audio, previousTranscript, _signal, previousSpeakers) => {
        const res = await transcribePost(
          new Request("http://127.0.0.1:5173/api/gemini/transcribe", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Origin: "http://127.0.0.1:5173",
              "oai-authenticated-user-id": "test-user",
              "x-gemini-key": "test-key",
            },
            body: JSON.stringify({
              audio,
              diarize: true,
              ...(previousTranscript ? { previousTranscript } : {}),
              ...(previousSpeakers ? { previousSpeakers } : {}),
            }),
          }),
        );
        statuses.push(res.status);
        if (!res.ok) {
          const err = new Error(`HTTP ${res.status}`);
          err.status = res.status;
          throw err;
        }
        return res.json();
      },
      onChunkTranscript: (result) => emitted.push(result),
    });

    assert.equal(summary.completedChunks, 2);
    assert.equal(summary.emittedCount, 2);
    assert.deepEqual(statuses, [200, 200]);
    assert.deepEqual(emitted[0].turns, [
      { speaker: "_1", text: "First imported turn." },
      { speaker: "-speaker_1", text: "Second imported turn." },
    ]);
    assert.deepEqual(emitted[1].turns, [
      { speaker: "_1", text: "Final imported turn." },
    ]);
  } finally {
    globalThis.fetch = origFetch;
  }

  // Part 2: Filter invalid speaker IDs out of outbound previousSpeakers
  const seenPrevSpeakers = [];
  let filterCall = 0;
  await media.transcribeMediaChunks({
    chunks,
    transcribe: async (_audio, _prevText, _signal, prevSpeakers) => {
      seenPrevSpeakers.push(prevSpeakers ? [...prevSpeakers] : undefined);
      filterCall++;
      if (filterCall === 1) {
        return {
          text: "Mixed speaker validity.",
          turns: [
            { speaker: "bad speaker!", text: "Should not be forwarded." },
            { speaker: "-speaker_1", text: "Should be forwarded." },
          ],
        };
      }
      return {
        text: "Chunk two.",
        turns: [{ speaker: "-speaker_1", text: "Chunk two." }],
      };
    },
  });

  assert.equal(seenPrevSpeakers[0], undefined);
  assert.deepEqual(seenPrevSpeakers[1], [
    { speaker: "-speaker_1", text: "Should be forwarded." },
  ]);
});

test("trimTurnOverlap trims multi-speaker overlaps sequentially, preserves single-speaker overlap, and falls back on speaker relabeling", async () => {
  const { chunks } = await loadModules();
  const { trimTurnOverlap } = chunks;

  // 1. Speaker switch inside an overlap window
  assert.deepEqual(
    trimTurnOverlap(
      [
        { speaker: "speaker_1", text: "Please check the dose." },
        { speaker: "speaker_2", text: "Do not exceed" },
      ],
      [
        { speaker: "speaker_1", text: "check the dose." },
        { speaker: "speaker_2", text: "Do not exceed 0.25 mg." },
      ],
      "Please check the dose. Do not exceed",
    ),
    [{ speaker: "speaker_2", text: "0.25 mg." }],
  );

  // 2. Three-turn sequential overlap across speaker switches
  assert.deepEqual(
    trimTurnOverlap(
      [
        { speaker: "speaker_1", text: "Check the protocol first." },
        { speaker: "speaker_2", text: "Confirmed on chart." },
        { speaker: "speaker_1", text: "Then administer" },
      ],
      [
        { speaker: "speaker_1", text: "the protocol first." },
        { speaker: "speaker_2", text: "Confirmed on chart." },
        { speaker: "speaker_1", text: "Then administer slowly." },
        { speaker: "speaker_2", text: "Understood." },
      ],
      "Check the protocol first. Confirmed on chart. Then administer",
    ),
    [
      { speaker: "speaker_1", text: "slowly." },
      { speaker: "speaker_2", text: "Understood." },
    ],
  );

  // 3. Single-speaker partial overlap and full-turn suppression
  assert.deepEqual(
    trimTurnOverlap(
      [{ speaker: "speaker_1", text: "Welcome to lecture one." }],
      [
        { speaker: "speaker_1", text: "lecture one. Let us begin." },
        { speaker: "speaker_2", text: "Ready." },
      ],
      "Welcome to lecture one.",
    ),
    [
      { speaker: "speaker_1", text: "Let us begin." },
      { speaker: "speaker_2", text: "Ready." },
    ],
  );
  assert.deepEqual(
    trimTurnOverlap(
      [{ speaker: "speaker_1", text: "Any questions so far?" }],
      [
        { speaker: "speaker_1", text: "questions so far?" },
        { speaker: "speaker_2", text: "Yes, about the midterm." },
      ],
      "Any questions so far?",
    ),
    [{ speaker: "speaker_2", text: "Yes, about the midterm." }],
  );

  // 4. Speaker relabeling across chunks falls back to previousTranscript without dropping unrelated speech
  assert.deepEqual(
    trimTurnOverlap(
      [{ speaker: "speaker_1", text: "Please check the dose carefully." }],
      [
        { speaker: "speaker_2", text: "the dose carefully. Next patient." },
        { speaker: "speaker_3", text: "Ready to review." },
      ],
      "Please check the dose carefully.",
    ),
    [
      { speaker: "speaker_2", text: "Next patient." },
      { speaker: "speaker_3", text: "Ready to review." },
    ],
  );

  // 5. Empty previousTurns falls back to previousTranscript
  assert.deepEqual(
    trimTurnOverlap(
      [],
      [{ speaker: "speaker_1", text: "the dose carefully. Next step." }],
      "Please check the dose carefully.",
    ),
    [{ speaker: "speaker_1", text: "Next step." }],
  );

  // 6. Stops advancing when subsequent turn fails to match or has incompatible speaker
  assert.deepEqual(
    trimTurnOverlap(
      [
        { speaker: "speaker_1", text: "Please check the dose." },
        { speaker: "speaker_2", text: "Do not exceed" },
      ],
      [
        { speaker: "speaker_1", text: "check the dose." },
        { speaker: "speaker_3", text: "Unrelated interruption." },
      ],
      "Please check the dose. Do not exceed",
    ),
    [{ speaker: "speaker_3", text: "Unrelated interruption." }],
  );

  // 7. All turns trimmed completely to empty
  assert.deepEqual(
    trimTurnOverlap(
      [
        { speaker: "speaker_1", text: "Please check the dose." },
        { speaker: "speaker_2", text: "Do not exceed" },
      ],
      [
        { speaker: "speaker_1", text: "check the dose." },
        { speaker: "speaker_2", text: "Do not exceed" },
      ],
      "Please check the dose. Do not exceed",
    ),
    [],
  );
});

test("GeminiChunks and transcribeMediaChunks trim multi-speaker overlaps, keep refinementWindow contiguous, handle relabel fallback, and reset on silence", async () => {
  const { chunks, media, fast } = await loadModules();
  const { GeminiChunks } = chunks;

  // Part 1: GeminiChunks live recording with speaker switch inside overlap window
  let micCb = null;
  const fakeMic = {
    setCallbacks(cb) {
      micCb = cb;
    },
    async flush() {},
    async release() {},
    getActiveDeviceId() {
      return "";
    },
  };

  const liveEmitted = [];
  const liveSeenPrevTranscripts = [];
  let liveCall = 0;
  const recorder = new GeminiChunks(
    {
      transcribe: async (_audio, prevTranscript) => {
        liveSeenPrevTranscripts.push(prevTranscript);
        liveCall++;
        if (liveCall === 1) {
          return {
            text: "Please check the dose. Do not exceed",
            turns: [
              { speaker: "speaker_1", text: "Please check the dose." },
              { speaker: "speaker_2", text: "Do not exceed" },
            ],
          };
        }
        if (liveCall === 2) {
          return {
            text: "check the dose. Do not exceed 0.25 mg.",
            turns: [
              { speaker: "speaker_1", text: "check the dose." },
              { speaker: "speaker_2", text: "Do not exceed 0.25 mg." },
            ],
          };
        }
        if (liveCall === 3) {
          // Empty/silence chunk resets overlapAnchor and lastTurns while keeping lastTranscript
          return { text: "", turns: [] };
        }
        if (liveCall === 4) {
          // Chunk 4 starts with chunk 2's trailing phrase ("0.25 mg.") after silence;
          // neither stale lastTurns nor stale overlapAnchor may trim it.
          return {
            text: "0.25 mg. New follow-up.",
            turns: [
              { speaker: "speaker_2", text: "0.25 mg. New follow-up." },
            ],
          };
        }
        if (liveCall === 5) {
          // Chunk 5 is fully trimmed by chunk 4's overlap, which must also clear overlapAnchor and lastTurns
          return {
            text: "New follow-up.",
            turns: [
              { speaker: "speaker_2", text: "New follow-up." },
            ],
          };
        }
        // Chunk 6 repeats chunk 4's trailing phrase after the all-trimmed chunk 5; must not be trimmed
        return {
          text: "New follow-up. Final check.",
          turns: [
            { speaker: "speaker_2", text: "New follow-up. Final check." },
          ],
        };
      },
      onFinal: (text, _at, speaker) => liveEmitted.push({ text, speaker }),
      onInterim: () => {},
      onState: () => {},
      onLevel: () => {},
      onError: () => {},
    },
    { maxAttempts: 1, coalesce: false, overlapMs: 500 },
  );

  recorder.startWithMic(fakeMic);
  const speechFrame = new Uint8Array(32000);
  const feedForcedChunk = () => {
    for (let f = 0; f < 6; f++) {
      micCb.onFrame(speechFrame, 0.5, 0.2);
    }
  };
  for (let n = 0; n < 6; n++) {
    feedForcedChunk();
  }
  await recorder.stop();

  assert.deepEqual(liveEmitted, [
    { speaker: "speaker_1", text: "Please check the dose." },
    { speaker: "speaker_2", text: "Do not exceed" },
    { speaker: "speaker_2", text: "0.25 mg." },
    { speaker: "speaker_2", text: "0.25 mg. New follow-up." },
    { speaker: "speaker_2", text: "New follow-up. Final check." },
  ]);
  // Prompt context (lastTranscript) is still preserved across silence and all-trimmed chunks
  assert.match(liveSeenPrevTranscripts[3] ?? "", /0\.25 mg\./);
  assert.match(liveSeenPrevTranscripts[5] ?? "", /New follow-up\./);

  // Verify refinementWindow keeps speaker_2 fragments contiguous for semantic regrouping
  const liveSegments = liveEmitted.slice(0, 3).map((item, idx) => ({
    id: `live-${idx + 1}`,
    offset_ms: idx * 2000,
    english: item.text,
    chinese: `译文${idx + 1}`,
    translation_group: [],
    speaker: item.speaker,
  }));
  const liveWin = fast.refinementWindow(
    liveSegments,
    new Set(["live-2", "live-3"]),
  );
  assert.ok(liveWin);
  assert.deepEqual(
    liveWin.fragments.map((f) => f.id),
    ["live-2", "live-3"],
  );

  // Part 2: transcribeMediaChunks with multi-speaker overlap, speaker-relabel fallback, and silence reset
  const pcm = new Uint8Array(3200);
  const importChunks = [
    { index: 0, total: 5, startSample: 0, endSample: 1600, offsetMs: 0, hasOverlap: false, pcm },
    { index: 1, total: 5, startSample: 1600, endSample: 3200, offsetMs: 17000, hasOverlap: true, pcm },
    { index: 2, total: 5, startSample: 3200, endSample: 4800, offsetMs: 34000, hasOverlap: true, pcm },
    { index: 3, total: 5, startSample: 4800, endSample: 6400, offsetMs: 51000, hasOverlap: true, pcm },
    { index: 4, total: 5, startSample: 6400, endSample: 8000, offsetMs: 68000, hasOverlap: true, pcm },
  ];
  const importEmitted = [];
  let importCall = 0;
  await media.transcribeMediaChunks({
    chunks: importChunks,
    transcribe: async () => {
      importCall++;
      if (importCall === 1) {
        return {
          text: "Please check the dose. Do not exceed",
          turns: [
            { speaker: "speaker_1", text: "Please check the dose." },
            { speaker: "speaker_2", text: "Do not exceed" },
          ],
        };
      }
      if (importCall === 2) {
        // Speaker switch inside overlap window
        return {
          text: "check the dose. Do not exceed 0.25 mg.",
          turns: [
            { speaker: "speaker_1", text: "check the dose." },
            { speaker: "speaker_2", text: "Do not exceed 0.25 mg." },
          ],
        };
      }
      if (importCall === 3) {
        // Speaker relabeling fallback (speaker_2 relabeled to speaker_3)
        return {
          text: "exceed 0.25 mg. Monitor closely.",
          turns: [
            { speaker: "speaker_3", text: "exceed 0.25 mg. Monitor closely." },
          ],
        };
      }
      if (importCall === 4) {
        // Silence resets overlapAnchor and overlapAnchorTurns
        return { text: "", turns: [] };
      }
      // After silence, repeated words must not be trimmed
      return {
        text: "Monitor closely. Final note.",
        turns: [{ speaker: "speaker_3", text: "Monitor closely. Final note." }],
      };
    },
    onChunkTranscript: (result) => importEmitted.push(result),
  });

  assert.equal(importEmitted.length, 4);
  assert.deepEqual(importEmitted[0].turns, [
    { speaker: "speaker_1", text: "Please check the dose." },
    { speaker: "speaker_2", text: "Do not exceed" },
  ]);
  assert.deepEqual(importEmitted[1].turns, [
    { speaker: "speaker_2", text: "0.25 mg." },
  ]);
  assert.equal(importEmitted[1].text, "0.25 mg.");
  assert.deepEqual(importEmitted[2].turns, [
    { speaker: "speaker_3", text: "Monitor closely." },
  ]);
  assert.deepEqual(importEmitted[3].turns, [
    { speaker: "speaker_3", text: "Monitor closely. Final note." },
  ]);

  // Verify refinementWindow keeps speaker_2 fragments from chunks 1 & 2 contiguous
  const importTurns = [...importEmitted[0].turns, ...importEmitted[1].turns];
  const importSegments = importTurns.map((turn, idx) => ({
    id: `m-${idx + 1}`,
    offset_ms: idx * 2000,
    english: turn.text,
    chinese: `导入译文${idx + 1}`,
    translation_group: [],
    speaker: turn.speaker,
  }));
  const importWin = fast.refinementWindow(
    importSegments,
    new Set(["m-2", "m-3"]),
  );
  assert.ok(importWin);
  assert.deepEqual(
    importWin.fragments.map((f) => f.id),
    ["m-2", "m-3"],
  );
});

test("isTransientSpeakerPatchError preserves pending speaker edits on 401/408/429/0/5xx and auth recovery errors while permanent 4xx still reverts", async () => {
  const [hookSrc, clientSrc, typesSrc, pollingSrc, abortSrc, semanticSrc] =
    await Promise.all([
      readFile(path.join(root, "hooks/use-classroom.ts"), "utf8"),
      readFile(path.join(root, "lib/classroom-client.ts"), "utf8"),
      readFile(path.join(root, "lib/classroom-types.ts"), "utf8"),
      readFile(path.join(root, "lib/classroom-polling.ts"), "utf8"),
      readFile(path.join(root, "lib/abortable-sleep.ts"), "utf8"),
      readFile(path.join(root, "lib/semantic-translation.ts"), "utf8"),
    ]);

  const typesUrl = transpileToDataUrl(typesSrc);
  const pollingUrl = transpileToDataUrl(pollingSrc);
  const abortUrl = transpileToDataUrl(abortSrc);
  const semanticUrl = transpileToDataUrl(semanticSrc);
  const clientUrl = transpileToDataUrl(clientSrc, {
    "./abortable-sleep": abortUrl,
    "./classroom-types": typesUrl,
    "./classroom-polling": pollingUrl,
    "./semantic-translation": semanticUrl,
  });

  const fnMatch = hookSrc.match(
    /export function isTransientSpeakerPatchError\([\s\S]*?\n\}/,
  );
  assert.ok(
    fnMatch,
    "isTransientSpeakerPatchError must be exported from hooks/use-classroom.ts",
  );
  const helperUrl = transpileToDataUrl(
    `import { isAuthRecoveryError, toRecoveryError } from "./classroom-client";\n${fnMatch[0]}`,
    { "./classroom-client": clientUrl },
  );
  const [{ ApiError }, { isTransientSpeakerPatchError }] = await Promise.all([
    import(clientUrl),
    import(helperUrl),
  ]);

  // Transient / recoverable errors must preserve pending speaker edits
  for (const status of [0, 401, 408, 429, 500, 502, 503, 504]) {
    assert.equal(
      isTransientSpeakerPatchError(new ApiError(status, `HTTP ${status}`)),
      true,
      `ApiError(${status}) must be treated as transient`,
    );
    assert.equal(
      isTransientSpeakerPatchError({ status }),
      true,
      `plain error with status ${status} must be treated as transient`,
    );
  }

  // Non-numeric / network / missing status errors are transient
  assert.equal(isTransientSpeakerPatchError(new TypeError("Failed to fetch")), true);
  assert.equal(isTransientSpeakerPatchError(new Error("Network offline")), true);
  assert.equal(isTransientSpeakerPatchError({ status: Number.NaN }), true);
  assert.equal(isTransientSpeakerPatchError(null), true);
  assert.equal(isTransientSpeakerPatchError(undefined), true);

  // Auth recovery error codes are transient even if paired with non-401 status
  for (const code of [
    "LOCAL_SESSION_EXPIRED",
    "UNAUTHORIZED",
    "AUTH_REQUIRED",
    "SESSION_EXPIRED",
  ]) {
    assert.equal(
      isTransientSpeakerPatchError(new ApiError(403, "Auth expired", { code })),
      true,
      `auth recovery code ${code} must be treated as transient`,
    );
  }

  // Permanent 4xx errors must NOT be transient so they clear pending edits and revert UI
  for (const status of [400, 403, 404, 409, 422]) {
    assert.equal(
      isTransientSpeakerPatchError(new ApiError(status, `HTTP ${status}`)),
      false,
      `ApiError(${status}) must be treated as permanent`,
    );
    assert.equal(
      isTransientSpeakerPatchError({ status }),
      false,
      `plain error with status ${status} must be treated as permanent`,
    );
  }

  // Verify applySpeakerPatch delegates to isTransientSpeakerPatchError before clearing/reverting
  const applyIdx = hookSrc.indexOf("const applySpeakerPatch = useCallback(");
  const launchIdx = hookSrc.indexOf("const launchSpeakerPatch = useCallback(");
  assert.ok(applyIdx !== -1 && launchIdx > applyIdx);
  const applySlice = hookSrc.slice(applyIdx, launchIdx);
  const catchIdx = applySlice.indexOf("} catch (e) {");
  assert.ok(catchIdx !== -1);
  const catchSlice = applySlice.slice(catchIdx);
  assert.match(catchSlice, /if \(isTransientSpeakerPatchError\(e\)\)/);
  assert.ok(
    catchSlice.indexOf("isTransientSpeakerPatchError(e)") <
      catchSlice.indexOf("clearPendingIfMatchingToken()"),
    "transient check must run before clearPendingIfMatchingToken()",
  );
  assert.match(catchSlice, /confirmedSpeakerBySegRef\.current\.has\(segKey\)/);
  assert.match(catchSlice, /if \(status === 409\) \{\s*void refreshSegmentsForConflict\(anchorId\)/);

  // Verify reauthenticate() flushes pending speaker assignments after setError("")
  const reauthIdx = hookSrc.indexOf("async function reauthenticate(");
  const retrySyncIdx = hookSrc.indexOf("const retrySync = async () => {");
  assert.ok(reauthIdx !== -1 && retrySyncIdx > reauthIdx);
  const reauthSlice = hookSrc.slice(reauthIdx, retrySyncIdx);
  assert.match(reauthSlice, /void flush\(\);/);
  assert.match(reauthSlice, /void flushPendingSpeakerAssignmentsRef\.current\(\);/);
  assert.match(reauthSlice, /void retryPendingNotes\(\);/);
  assert.ok(
    reauthSlice.indexOf('setError("")') <
      reauthSlice.indexOf("void flushPendingSpeakerAssignmentsRef.current();"),
    "flushPendingSpeakerAssignmentsRef.current() must run after setError('') in reauthenticate()",
  );
});

