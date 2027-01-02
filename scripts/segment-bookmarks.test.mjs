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
          const isWrite =
            /\b(INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b/i.test(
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
  const typesSrc = await readFile(
    path.join(root, "lib/classroom-types.ts"),
    "utf8",
  );
  const typesUrl = transpileToDataUrl(typesSrc);

  const semanticSrc = await readFile(
    path.join(root, "lib/semantic-translation.ts"),
    "utf8",
  );
  const semanticUrl = transpileToDataUrl(semanticSrc);

  const summaryMdSrc = await readFile(
    path.join(root, "lib/summary-markdown.ts"),
    "utf8",
  );
  const summaryMdUrl = transpileToDataUrl(summaryMdSrc);

  const resilienceSrc = await readFile(
    path.join(root, "lib/gemini-resilience.ts"),
    "utf8",
  );
  const resilienceUrl = transpileToDataUrl(resilienceSrc);

  const abortSrc = await readFile(
    path.join(root, "lib/abortable-sleep.ts"),
    "utf8",
  );
  const abortUrl = transpileToDataUrl(abortSrc);

  const retryAfterSrc = await readFile(
    path.join(root, "lib/retry-after.ts"),
    "utf8",
  );
  const retryAfterUrl = transpileToDataUrl(retryAfterSrc);

  const fastSrc = await readFile(
    path.join(root, "lib/fast-translation.ts"),
    "utf8",
  );
  const fastUrl = transpileToDataUrl(fastSrc, {
    "./semantic-translation": semanticUrl,
    "./gemini-resilience": resilienceUrl,
    "./abortable-sleep": abortUrl,
    "./retry-after": retryAfterUrl,
  });

  const serverStubUrl = transpileToDataUrl(`
    export class HttpError extends Error {
      constructor(status, message, code) {
        super(message);
        this.status = status;
        this.code = code;
      }
    }
    export function db() {
      return globalThis.__bookmarkTestDb;
    }
  `);

  const storeSrc = await readFile(
    path.join(root, "lib/classroom-store.ts"),
    "utf8",
  );
  const storeUrl = transpileToDataUrl(storeSrc, {
    "./server": serverStubUrl,
    "./classroom-types": typesUrl,
    "./semantic-translation": semanticUrl,
    "./fast-translation": fastUrl,
  });

  const pollingSrc = await readFile(
    path.join(root, "lib/classroom-polling.ts"),
    "utf8",
  );
  const pollingUrl = transpileToDataUrl(pollingSrc);

  const clientSrc = await readFile(
    path.join(root, "lib/classroom-client.ts"),
    "utf8",
  );
  const clientUrl = transpileToDataUrl(clientSrc, {
    "./abortable-sleep": abortUrl,
    "./classroom-types": typesUrl,
    "./classroom-polling": pollingUrl,
    "./semantic-translation": semanticUrl,
  });

  const [typesMod, semanticMod, summaryMdMod, storeMod, clientMod] =
    await Promise.all([
      import(typesUrl),
      import(semanticUrl),
      import(summaryMdUrl),
      import(storeUrl),
      import(clientUrl),
    ]);

  return { typesMod, semanticMod, summaryMdMod, storeMod, clientMod };
}

const mods = await loadModules();

function setupDb(upToPrefix) {
  const sqlite = new DatabaseSync(":memory:");
  activeDb = createD1Adapter(sqlite);
  globalThis.__bookmarkTestDb = activeDb;
  return applyMigrations(sqlite, upToPrefix).then(() => sqlite);
}

test("migration 0014 persists bookmarked flag across standalone and grouped segments", async () => {
  const sqlite = await setupDb();
  const { createClassroom, saveSegments, readClassroom, updateSegment } =
    mods.storeMod;

  const c = await createClassroom("user1", "Algorithms 101");
  await saveSegments("user1", c.id, [
    {
      id: "seg-1",
      offset_ms: 10000,
      english: "This theorem will be on the midterm.",
      chinese: "这个定理会在期中考试中出现。",
    },
    {
      id: "seg-2",
      offset_ms: 25000,
      english: "First part of the proof",
      chinese: "证明的第一部分与第二部分合并。",
      translation_group: ["seg-2", "seg-3"],
    },
    {
      id: "seg-3",
      offset_ms: 28000,
      english: "and second part of the proof.",
      chinese: "",
    },
  ]);

  const initial = await readClassroom("user1", c.id);
  assert.equal(initial.segments.length, 3);
  assert.equal(initial.segments[0].bookmarked, undefined);

  // Bookmark standalone segment
  const res1 = await updateSegment("user1", c.id, "seg-1", {
    bookmarked: true,
    expected_segments_revision: initial.classroom.segments_revision,
  });
  assert.equal(res1.segment.bookmarked, true);
  assert.equal(
    res1.segments_revision,
    (initial.classroom.segments_revision ?? 0) + 1,
  );

  // Bookmark grouped anchor updates anchor + follower in DB
  const res2 = await updateSegment("user1", c.id, "seg-2", {
    bookmarked: true,
    expected_segments_revision: res1.segments_revision,
  });
  assert.equal(res2.segment.bookmarked, true);

  const afterBookmark = await readClassroom("user1", c.id);
  assert.equal(afterBookmark.segments[0].bookmarked, true);
  assert.equal(afterBookmark.segments[1].bookmarked, true);
  assert.equal(afterBookmark.segments[2].bookmarked, true);

  // Editing text preserves existing bookmarked flag
  const res3 = await updateSegment("user1", c.id, "seg-1", {
    english: "This theorem will definitely be on the midterm.",
    chinese: "这个定理肯定会在期中考试中出现。",
    expected_segments_revision: res2.segments_revision,
  });
  assert.equal(res3.segment.bookmarked, true);
  assert.equal(res3.segment.manually_edited, true);

  // Unbookmark clears flag on anchor and follower
  const res4 = await updateSegment("user1", c.id, "seg-2", {
    bookmarked: false,
    expected_segments_revision: res3.segments_revision,
  });
  assert.equal(res4.segment.bookmarked, undefined);

  const afterUnbookmark = await readClassroom("user1", c.id);
  assert.equal(afterUnbookmark.segments[0].bookmarked, true);
  assert.equal(afterUnbookmark.segments[1].bookmarked, undefined);
  assert.equal(afterUnbookmark.segments[2].bookmarked, undefined);

  sqlite.close();
});

test("legacy database without bookmarked column falls back cleanly on read and rejects bookmark writes with 503", async () => {
  const sqlite = await setupDb("0012_retired_segments.sql");
  const {
    createClassroom,
    saveSegments,
    readClassroom,
    readClassroomTranscriptForSummary,
    updateSegment,
  } = mods.storeMod;

  const c = await createClassroom("user1", "Legacy Lecture");
  await saveSegments("user1", c.id, [
    {
      id: "legacy-1",
      offset_ms: 5000,
      english: "Legacy segment before bookmark migration.",
      chinese: "迁移前的旧片段。",
    },
  ]);

  const loaded = await readClassroom("user1", c.id);
  assert.equal(loaded.segments.length, 1);
  assert.equal(loaded.segments[0].bookmarked, undefined);

  const summarySource = await readClassroomTranscriptForSummary("user1", c.id);
  assert.equal(summarySource.segments.length, 1);

  await assert.rejects(
    () => updateSegment("user1", c.id, "legacy-1", { bookmarked: true }),
    (err) => err && err.status === 503,
  );

  // Regular text update still succeeds on legacy DB
  const edited = await updateSegment("user1", c.id, "legacy-1", {
    english: "Updated legacy segment.",
    chinese: "已更新的旧片段。",
  });
  assert.equal(edited.segment.english, "Updated legacy segment.");

  sqlite.close();
});

test("displaySegments preserves bookmarked flag when any member fragment is bookmarked", () => {
  const { displaySegments } = mods.semanticMod;

  const segA = {
    id: "g1",
    offset_ms: 1000,
    english: "Dynamic programming",
    chinese: "动态规划把问题拆成子问题。",
    translation_group: ["g1", "g2"],
  };
  const segB = {
    id: "g2",
    offset_ms: 3000,
    english: "breaks problems into subproblems.",
    chinese: "",
    bookmarked: true,
  };

  const displayed1 = displaySegments([segA, segB]);
  assert.equal(displayed1.length, 1);
  assert.equal(displayed1[0].bookmarked, true);
  assert.equal(
    displayed1[0].english,
    "Dynamic programming breaks problems into subproblems.",
  );

  // Cache invalidates when member bookmark changes
  const segBUnbookmarked = { ...segB };
  delete segBUnbookmarked.bookmarked;
  const displayed2 = displaySegments([segA, segBUnbookmarked]);
  assert.equal(displayed2.length, 1);
  assert.equal(displayed2[0].bookmarked, undefined);
});

test("buildClassroomExport marks bookmarked segments in Markdown across languages and grouped rows", () => {
  const { buildClassroomExport } = mods.clientMod;

  const data = {
    classroom: {
      title: "Operating Systems",
      notes: "[00:15] Review semaphore deadlock",
      speaker_labels: { speaker_1: "Prof. Lin" },
    },
    segments: [
      {
        id: "s1",
        offset_ms: 15000,
        english: "A semaphore guards shared state.",
        chinese: "信号量用于保护共享状态。",
        speaker: "speaker_1",
        bookmarked: true,
      },
      {
        id: "s2",
        offset_ms: 32000,
        english: "Unbookmarked transition remark.",
        chinese: "未收藏的过渡句。",
      },
      {
        id: "s3",
        offset_ms: 45000,
        english: "Deadlock requires",
        chinese: "死锁需要四个必要条件。",
        translation_group: ["s3", "s4"],
      },
      {
        id: "s4",
        offset_ms: 48000,
        english: "four Coffman conditions.",
        chinese: "",
        bookmarked: true,
      },
    ],
    analyses: [],
  };

  const bilingualMd = buildClassroomExport(data, {
    format: "md",
    language: "bilingual",
  }).content;
  assert.match(
    bilingualMd,
    /★ \[00:15\] \*\*Prof\. Lin\*\*: A semaphore guards shared state\./,
  );
  assert.match(bilingualMd, /\[00:32\] Unbookmarked transition remark\./);
  assert.doesNotMatch(bilingualMd, /★ \[00:32\]/);
  assert.match(
    bilingualMd,
    /★ \[00:45\] Deadlock requires four Coffman conditions\./,
  );

  const enNoTsMd = buildClassroomExport(data, {
    format: "md",
    language: "en",
    includeTimestamps: false,
    includeSpeakers: false,
  }).content;
  assert.match(enNoTsMd, /^★ A semaphore guards shared state\.$/m);
  assert.match(enNoTsMd, /^Unbookmarked transition remark\.$/m);

  const zhOnlyMd = buildClassroomExport(data, {
    format: "md",
    language: "zh",
    includeTimestamps: true,
    includeSpeakers: false,
  }).content;
  assert.match(zhOnlyMd, /★ \[00:15\] 信号量用于保护共享状态。/);
});

test("timestamp formatting produces [MM:SS] and [HH:MM:SS] tokens parsed by summary-markdown", () => {
  const { formatTime } = mods.typesMod;
  const { parseTimestampToMs } = mods.summaryMdMod;

  const tokenShort = `[${formatTime(75_000)}]`;
  assert.equal(tokenShort, "[01:15]");
  assert.equal(parseTimestampToMs(tokenShort), 75_000);

  const tokenLong = `[${formatTime(3_725_000)}]`;
  assert.equal(tokenLong, "[01:02:05]");
  assert.equal(parseTimestampToMs(tokenLong), 3_725_000);
});

test("migration 0014_segment_bookmarks is registered cleanly with idx 14 and monotonic when", async () => {
  const journal = JSON.parse(
    await readFile(path.join(root, "drizzle/meta/_journal.json"), "utf8"),
  );
  const entry = journal.entries.find((e) => e.tag === "0014_segment_bookmarks");
  assert.ok(entry, "0014_segment_bookmarks entry must exist in _journal.json");
  assert.equal(entry.idx, 14);
  const prev = journal.entries[journal.entries.indexOf(entry) - 1];
  assert.ok(prev, "preceding journal entry must exist");
  assert.ok(
    entry.when > prev.when,
    `expected entry.when (${entry.when}) > prev.when (${prev.when})`,
  );
  const sql = await readFile(
    path.join(root, "drizzle/0014_segment_bookmarks.sql"),
    "utf8",
  );
  assert.match(sql, /ALTER TABLE `segments` ADD `bookmarked`/);
});

test("segmentSelectColumns defaults withBookmarked=false so pre-migration 2-arg queries (e.g. readSegmentGroup) succeed without bookmarked column", async () => {
  const storeSrc = await readFile(
    path.join(root, "lib/classroom-store.ts"),
    "utf8",
  );
  assert.match(
    storeSrc,
    /function segmentSelectColumns\(\s*withSpeakers:\s*boolean,\s*includeManuallyEdited\s*=\s*false,\s*withBookmarked\s*=\s*false,?\s*\)/,
    "segmentSelectColumns must default withBookmarked to false for pre-migration safety",
  );

  // Simulate a pre-0014 database (up to 0012) and execute a 2-arg CTE segment group query
  const sqlite = await setupDb("0012_zzzz");
  try {
    const owner = "owner-pre-0014";
    const classroomId = "cls-pre-0014";
    sqlite
      .prepare(
        "INSERT INTO classrooms(id,owner,title,created_at,notes,revision,segments_revision) VALUES (?,?,?,?,?,?,?)",
      )
      .run(classroomId, owner, "Pre-0014 Lecture", "2026-01-01T00:00:00Z", "", 1, 1);
    sqlite
      .prepare(
        "INSERT INTO segments(id,classroom_id,owner,offset_ms,english,chinese,translation_group,speaker) VALUES (?,?,?,?,?,?,?,?)",
      )
      .run(
        "seg-pre-1",
        classroomId,
        owner,
        1000,
        "Pre-migration segment.",
        "预迁移片段。",
        "[]",
        "speaker_1",
      );

    // Build column list matching segmentSelectColumns(true, false) with default withBookmarked=false
    const cols = "seq,id,offset_ms,english,chinese,translation_group,speaker";
    const rows = sqlite
      .prepare(
        `SELECT ${cols} FROM segments WHERE owner=? AND classroom_id=? AND id=?`,
      )
      .all(owner, classroomId, "seg-pre-1");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, "seg-pre-1");
    assert.equal("bookmarked" in rows[0], false);
  } finally {
    sqlite.close();
  }
});

test("readSegmentGroup preserves bookmarked flag post-0014 and falls back cleanly on pre-0014 databases", async () => {
  const { createClassroom, saveSegments, updateSegment, readSegmentGroup } =
    mods.storeMod;

  // 1. Post-0014 database: readSegmentGroup returns bookmarked=true for bookmarked anchor & follower
  const sqlitePost = await setupDb();
  try {
    const c = await createClassroom("user-rsg", "Systems Lecture");
    await saveSegments("user-rsg", c.id, [
      {
        id: "rsg-a",
        offset_ms: 1000,
        english: "Anchor part",
        chinese: "锚点与从属合并译文。",
        translation_group: ["rsg-a", "rsg-b"],
      },
      {
        id: "rsg-b",
        offset_ms: 3000,
        english: "follower part.",
        chinese: "",
      },
      {
        id: "rsg-c",
        offset_ms: 5000,
        english: "Unbookmarked standalone.",
        chinese: "未收藏独立句。",
      },
    ]);

    await updateSegment("user-rsg", c.id, "rsg-a", { bookmarked: true });

    const group = await readSegmentGroup("user-rsg", c.id, "rsg-b");
    assert.equal(group.segments.length, 2);
    assert.equal(group.segments[0].id, "rsg-a");
    assert.equal(group.segments[0].bookmarked, true);
    assert.equal(group.segments[1].id, "rsg-b");
    assert.equal(group.segments[1].bookmarked, true);

    const standalone = await readSegmentGroup("user-rsg", c.id, "rsg-c");
    assert.equal(standalone.segments.length, 1);
    assert.equal(standalone.segments[0].bookmarked, undefined);
  } finally {
    sqlitePost.close();
  }

  // 2. Pre-0014 database (up to 0013_speaker_labels_revision): readSegmentGroup falls back cleanly
  const sqlitePre = await setupDb("0013_speaker_labels_revision.sql");
  try {
    const c = await createClassroom("user-rsg-pre", "Pre-0014 Lecture");
    await saveSegments("user-rsg-pre", c.id, [
      {
        id: "rsg-pre-1",
        offset_ms: 2000,
        english: "Before bookmark column.",
        chinese: "尚未迁移书签列。",
      },
    ]);

    const group = await readSegmentGroup("user-rsg-pre", c.id, "rsg-pre-1");
    assert.equal(group.segments.length, 1);
    assert.equal(group.segments[0].id, "rsg-pre-1");
    assert.equal(group.segments[0].bookmarked, undefined);
  } finally {
    sqlitePre.close();
  }
});

test("activateDetailMatch exits bookmarksOnly for unbookmarked matches and keeps callback refs stable for React.memo", async () => {
  const recordPageSrc = await readFile(
    path.join(root, "app/records/[id]/page.tsx"),
    "utf8",
  );
  const livePageSrc = await readFile(path.join(root, "app/page.tsx"), "utf8");

  // 1. activateDetailMatch exits bookmarksOnly when jumping to an unbookmarked transcript match
  assert.match(
    recordPageSrc,
    /const activateDetailMatch = useCallback\(\s*\(match: DetailSearchMatch\) => \{\s*if \(match\.panel === "transcript"\) \{\s*if \(\s*bookmarksOnlyRef\.current &&\s*!bookmarkedSegmentIdsRef\.current\.has\(match\.segmentId\)\s*\) \{\s*setBookmarksOnly\(false\);\s*\}/,
  );

  // 2. handleToggleBookmark reads dataRef.current and does NOT depend on data
  const toggleMatch = recordPageSrc.match(
    /const handleToggleBookmark = useCallback\([\s\S]*?\n  \);/,
  );
  assert.ok(toggleMatch, "handleToggleBookmark must exist");
  assert.match(toggleMatch[0], /dataRef\.current/);
  assert.match(toggleMatch[0], /\[runArchiveBookmarkPatch\]\s*,?\s*\);$/);

  // 3. getCurrentNotesTimestampMs in app/records/[id]/page.tsx depends only on [getCurrentTimelineMs]
  const recordTsMatch = recordPageSrc.match(
    /const getCurrentNotesTimestampMs = useCallback\([\s\S]*?\}, \[[^\]]*\]\);/,
  );
  assert.ok(recordTsMatch, "record getCurrentNotesTimestampMs must exist");
  assert.match(recordTsMatch[0], /\}, \[getCurrentTimelineMs\]\);$/);

  // 4. getCurrentNotesTimestampMs in app/page.tsx depends only on [getCurrentElapsedMs], not [c]
  const liveTsMatch = livePageSrc.match(
    /const getCurrentNotesTimestampMs = useCallback\([\s\S]*?\}, \[[^\]]*\]\);/,
  );
  assert.ok(liveTsMatch, "live getCurrentNotesTimestampMs must exist");
  assert.match(liveTsMatch[0], /segmentsRef\.current/);
  assert.match(liveTsMatch[0], /\}, \[getCurrentElapsedMs\]\);$/);
});

test("BilingualTranscriptRow wraps row actions in .segment-row-actions and globals.css defines desktop + 640px mobile grid tracks", async () => {
  const rowSrc = await readFile(
    path.join(root, "components/bilingual-transcript-row.tsx"),
    "utf8",
  );
  const cssSrc = await readFile(path.join(root, "app/globals.css"), "utf8");

  assert.match(
    rowSrc,
    /<div className="segment-row-actions">\s*\{bookmarkButton\}\s*\{editTriggerButton\}\s*<\/div>/,
  );
  assert.match(rowSrc, /className="segment-row-content"/);
  assert.match(rowSrc, /hasRowActions \? "has-row-actions" : ""/);

  // Desktop & shared rules
  assert.match(cssSrc, /\.segment-row-actions\s*\{[\s\S]*?display:\s*inline-flex;/);
  assert.match(cssSrc, /\.segment-row-content\s*\{[\s\S]*?min-width:\s*0;/);
  assert.match(
    cssSrc,
    /\.transcript-row\.has-row-actions,\s*\.transcript-row\.has-bookmark-control\s*\{[\s\S]*?grid-template-columns:\s*44px minmax\(0, 1fr\) auto;/,
  );
  assert.match(
    cssSrc,
    /\.record-transcript\.has-row-actions,\s*\.record-transcript\.has-bookmark-control\s*\{[\s\S]*?grid-template-columns:\s*74px minmax\(0, 1fr\) auto;/,
  );

  // Mobile 640px explicit track placement for both variants
  const mobileBlock = cssSrc.slice(cssSrc.lastIndexOf("@media (max-width: 640px)"));
  assert.match(
    mobileBlock,
    /\.record-transcript\.has-row-actions \.segment-row-actions[\s\S]*?grid-column:\s*2;[\s\S]*?grid-row:\s*1;/,
  );
  assert.match(
    mobileBlock,
    /\.record-transcript\.has-row-actions \.segment-row-content[\s\S]*?grid-column:\s*1 \/ -1;[\s\S]*?grid-row:\s*2;/,
  );
  assert.match(
    mobileBlock,
    /\.transcript-row\.has-row-actions \.segment-row-actions[\s\S]*?grid-column:\s*3;[\s\S]*?grid-row:\s*1;/,
  );
});

test("live and archive bookmark handlers share patchSegmentBookmark and pure row helpers without inline duplicates or raw fetch PATCHes", async () => {
  const [hookSrc, recordPageSrc] = await Promise.all([
    readFile(path.join(root, "hooks/use-classroom.ts"), "utf8"),
    readFile(path.join(root, "app/records/[id]/page.tsx"), "utf8"),
  ]);

  const liveApplyIdx = hookSrc.indexOf("const applyBookmarkPatch = useCallback(");
  const liveLaunchIdx = hookSrc.indexOf("const launchBookmarkPatch = useCallback(");
  const liveApplySlice = hookSrc.slice(liveApplyIdx, liveLaunchIdx);
  assert.match(liveApplySlice, /patchSegmentBookmark\(/);
  assert.match(liveApplySlice, /applyTokenGuardedSegmentPatch\(/);
  assert.match(liveApplySlice, /rollbackTokenGuardedSegmentPatch\(/);
  assert.doesNotMatch(liveApplySlice, /const patchRowBookmark\s*=/);
  assert.doesNotMatch(liveApplySlice, /\bfetch\(/);

  const liveToggleIdx = hookSrc.indexOf("const toggleSegmentBookmark = useCallback(");
  const liveToggleEnd = hookSrc.indexOf("const assignSegmentSpeaker =", liveToggleIdx);
  const liveToggleSlice = hookSrc.slice(
    liveToggleIdx,
    liveToggleEnd > liveToggleIdx ? liveToggleEnd : liveToggleIdx + 2500,
  );
  assert.match(liveToggleSlice, /resolveSegmentGroupTargetIds\(/);
  assert.match(liveToggleSlice, /patchSegmentRows\(/);
  assert.match(liveToggleSlice, /pruneSupersededPendingEntries\(/);
  assert.doesNotMatch(liveToggleSlice, /const patchRowBookmark\s*=/);

  const archiveRunIdx = recordPageSrc.indexOf("const runArchiveBookmarkPatch = useCallback(");
  const archiveFlushIdx = recordPageSrc.indexOf("const flushPendingArchiveBookmark = useCallback(");
  const archiveRunSlice = recordPageSrc.slice(archiveRunIdx, archiveFlushIdx);
  assert.match(archiveRunSlice, /patchSegmentBookmark\(/);
  assert.match(archiveRunSlice, /applyTokenGuardedSegmentPatch\(/);
  assert.match(archiveRunSlice, /snapshotConfirmedSegmentValues\(/);
  assert.match(archiveRunSlice, /rollbackTokenGuardedSegmentPatch\(/);
  assert.doesNotMatch(archiveRunSlice, /const patchRowBookmark\s*=/);
  assert.doesNotMatch(archiveRunSlice, /\bfetch\(/);

  const archiveToggleIdx = recordPageSrc.indexOf("const handleToggleBookmark = useCallback(");
  const archiveSpeakerLabelsIdx = recordPageSrc.indexOf("const speakerLabels: SpeakerLabels = useMemo(");
  const archiveToggleSlice = recordPageSrc.slice(archiveToggleIdx, archiveSpeakerLabelsIdx);
  assert.match(archiveToggleSlice, /resolveSegmentGroupTargetIds\(/);
  assert.match(archiveToggleSlice, /patchSegmentRows\(/);
  assert.match(archiveToggleSlice, /pruneSupersededPendingEntries\(/);
  assert.doesNotMatch(archiveToggleSlice, /const patchRowBookmark\s*=/);
});


