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
  const resilienceUrl = transpileToDataUrl(resilienceSrc);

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
    "./semantic-translation": semanticUrl,
  });

  const [types, semantic, resilience, fast, client, media, store] =
    await Promise.all([
      import(typesUrl),
      import(semanticUrl),
      import(resilienceUrl),
      import(fastUrl),
      import(clientUrl),
      import(mediaUrl),
      import(storeUrl),
    ]);

  return { types, semantic, resilience, fast, client, media, store };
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

  // Save classroom speaker_labels with sanitization and optimistic concurrency
  const updatedClassroom = await store.saveSpeakerLabels(
    "u1",
    c.id,
    { speaker_1: "  Prof.\nLin  ", speaker_2: "Alex" },
    c.revision,
  );
  assert.deepEqual(updatedClassroom.speaker_labels, {
    speaker_1: "Prof. Lin",
    speaker_2: "Alex",
  });
  assert.equal(updatedClassroom.revision, c.revision + 1);

  await assert.rejects(
    () =>
      store.saveSpeakerLabels(
        "u1",
        c.id,
        { speaker_1: "Stale" },
        c.revision,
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
  assert.match(blockerSlice, /pendingSpeakerAssignmentsRef\.current\.size > 0/);
  assert.match(blockerSlice, /speakerPatchInFlightRef\.current\.size > 0/);
});
