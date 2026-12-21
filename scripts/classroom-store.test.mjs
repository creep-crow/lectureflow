import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function createD1Adapter(sqlite, onQuery) {
  function prepare(sql) {
    return {
      _sql: sql,
      _params: [],
      bind(...params) {
        this._params = params;
        return this;
      },
      async first() {
        onQuery?.(this._sql, this._params);
        const row = sqlite.prepare(this._sql).get(...this._params);
        return row ?? null;
      },
      async all() {
        onQuery?.(this._sql, this._params);
        const results = sqlite.prepare(this._sql).all(...this._params);
        return { results };
      },
      async run() {
        onQuery?.(this._sql, this._params);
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
        for (const s of stmts) results.push(await s.run());
        sqlite.exec("COMMIT");
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
      return results;
    },
  };
}

let activeDb;

async function loadClassroomStore() {
  const semanticSrc = await readFile(
    path.join(root, "lib/semantic-translation.ts"),
    "utf8",
  );
  const semanticJs = ts.transpileModule(semanticSrc, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
    },
  }).outputText;
  const semanticUrl =
    "data:text/javascript;base64," + Buffer.from(semanticJs).toString("base64");

  globalThis.__TEST_LECTUREFLOW_DB__ = () => activeDb;
  const serverStub = `
    export class HttpError extends Error {
      constructor(status, message) { super(message); this.status = status; }
    }
    export function db() { return globalThis.__TEST_LECTUREFLOW_DB__(); }
  `;
  const serverUrl =
    "data:text/javascript;base64," + Buffer.from(serverStub).toString("base64");

  const storeSrc = await readFile(
    path.join(root, "lib/classroom-store.ts"),
    "utf8",
  );
  let storeJs = ts.transpileModule(storeSrc, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
    },
  }).outputText;
  storeJs = storeJs
    .replaceAll('"./server"', JSON.stringify(serverUrl))
    .replaceAll("'./server'", JSON.stringify(serverUrl))
    .replaceAll('"./semantic-translation"', JSON.stringify(semanticUrl))
    .replaceAll("'./semantic-translation'", JSON.stringify(semanticUrl));

  return import(
    "data:text/javascript;base64," + Buffer.from(storeJs).toString("base64")
  );
}

const store = await loadClassroomStore();

async function migrationFiles() {
  const dir = path.join(root, "drizzle");
  return (await readdir(dir))
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((f) => ({ name: f, fullPath: path.join(dir, f) }));
}

async function execMigration(sqlite, filePath) {
  const sql = await readFile(filePath, "utf8");
  for (const stmt of sql.split("--> statement-breakpoint")) {
    const trimmed = stmt.trim();
    if (trimmed) sqlite.exec(trimmed);
  }
}

async function createMigratedDb(onQuery) {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of await migrationFiles()) {
    await execMigration(sqlite, file.fullPath);
  }
  activeDb = createD1Adapter(sqlite, onQuery);
  return sqlite;
}

test("Drizzle migration 0003 backfills translation_anchor_id idempotently and creates composite index", async () => {
  const files = await migrationFiles();
  const preAnchor = files.filter((f) => !f.name.startsWith("0003_"));
  const anchorMigration = files.find((f) => f.name.startsWith("0003_"));
  assert.ok(anchorMigration, "Expected 0003 migration file");

  const sqlite = new DatabaseSync(":memory:");
  for (const file of preAnchor) await execMigration(sqlite, file.fullPath);

  const c1 = crypto.randomUUID();
  const c2 = crypto.randomUUID();
  const owner = "owner-1";
  sqlite
    .prepare(
      "INSERT INTO classrooms(id,owner,title,created_at) VALUES (?,?,?,?)",
    )
    .run(c1, owner, "Class 1", new Date().toISOString());
  sqlite
    .prepare(
      "INSERT INTO classrooms(id,owner,title,created_at) VALUES (?,?,?,?)",
    )
    .run(c2, owner, "Class 2", new Date().toISOString());

  const [a, b, c, d, x, y] = Array.from({ length: 6 }, () =>
    crypto.randomUUID(),
  );
  const insert = sqlite.prepare(
    "INSERT INTO segments(id,classroom_id,owner,offset_ms,english,chinese,translation_group) VALUES (?,?,?,?,?,?,?)",
  );
  insert.run(a, c1, owner, 0, "A", "甲乙", JSON.stringify([a, b]));
  insert.run(b, c1, owner, 1000, "B", "", "[]");
  insert.run(c, c1, owner, 2000, "C", "丙", JSON.stringify([c]));
  insert.run(d, c1, owner, 3000, "D", "丁", "[]");
  insert.run(x, c2, owner, 0, "X", "XY", JSON.stringify([x, y]));
  insert.run(y, c2, owner, 1000, "Y", "", "[]");

  await execMigration(sqlite, anchorMigration.fullPath);

  const readAnchors = () =>
    Object.fromEntries(
      sqlite
        .prepare("SELECT id, translation_anchor_id FROM segments")
        .all()
        .map((r) => [r.id, r.translation_anchor_id]),
    );

  const expectedAnchors = {
    [a]: a,
    [b]: a,
    [c]: c,
    [d]: null,
    [x]: x,
    [y]: x,
  };
  assert.deepEqual(readAnchors(), expectedAnchors);

  const indexes = sqlite
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='segments'",
    )
    .all()
    .map((r) => r.name);
  assert.ok(indexes.includes("idx_segments_classroom_anchor"));

  // Re-running the backfill UPDATE alone must be idempotent.
  const sql = await readFile(anchorMigration.fullPath, "utf8");
  const backfillStmt = sql
    .split("--> statement-breakpoint")
    .map((s) => s.trim())
    .find((s) => /^UPDATE\b/i.test(s));
  assert.ok(backfillStmt, "Expected backfill UPDATE statement in migration");
  sqlite.exec(backfillStmt);
  assert.deepEqual(readAnchors(), expectedAnchors);

  sqlite.close();
});

test("Drizzle migration 0003 backfills a large 4,000-segment classroom in a single pass with classroom/owner isolation", async () => {
  const files = await migrationFiles();
  const preAnchor = files.filter((f) => !f.name.startsWith("0003_"));
  const anchorMigration = files.find((f) => f.name.startsWith("0003_"));
  assert.ok(anchorMigration, "Expected 0003 migration file");

  const sqlite = new DatabaseSync(":memory:");
  for (const file of preAnchor) await execMigration(sqlite, file.fullPath);

  const now = new Date().toISOString();
  const c1 = crypto.randomUUID();
  const c2 = crypto.randomUUID();
  const c3 = crypto.randomUUID();
  const owner1 = "owner-large-1";
  const owner2 = "owner-large-2";
  const insertClassroom = sqlite.prepare(
    "INSERT INTO classrooms(id,owner,title,created_at) VALUES (?,?,?,?)",
  );
  insertClassroom.run(c1, owner1, "Large Classroom", now);
  insertClassroom.run(c2, owner1, "Other Classroom Same Owner", now);
  insertClassroom.run(c3, owner2, "Other Owner Classroom", now);

  const insertSegment = sqlite.prepare(
    "INSERT INTO segments(id,classroom_id,owner,offset_ms,english,chinese,translation_group) VALUES (?,?,?,?,?,?,?)",
  );

  const expectedAnchors = new Map();
  const pairedCount = 4000;
  const ungroupedCount = 20;

  sqlite.exec("BEGIN");
  for (let i = 0; i < pairedCount; i += 2) {
    const id1 = `large-seg-${i}`;
    const id2 = `large-seg-${i + 1}`;
    insertSegment.run(
      id1,
      c1,
      owner1,
      i * 1000,
      `Sentence ${i}`,
      `译文 ${i}`,
      JSON.stringify([id1, id2]),
    );
    insertSegment.run(
      id2,
      c1,
      owner1,
      (i + 1) * 1000,
      `Sentence ${i + 1}`,
      "",
      "[]",
    );
    expectedAnchors.set(id1, id1);
    expectedAnchors.set(id2, id1);
  }
  for (let i = 0; i < ungroupedCount; i += 1) {
    const id = `large-ungrouped-${i}`;
    insertSegment.run(
      id,
      c1,
      owner1,
      (pairedCount + i) * 1000,
      `Draft ${i}`,
      `初译 ${i}`,
      "[]",
    );
    expectedAnchors.set(id, null);
  }

  // Foreign classroom and foreign owner targets that must not be overwritten
  // even if a malformed anchor in c1 references their IDs.
  const otherClassroomSeg = "other-classroom-seg";
  const otherOwnerSeg = "other-owner-seg";
  const malformedAnchor = "malformed-anchor";
  insertSegment.run(
    otherClassroomSeg,
    c2,
    owner1,
    0,
    "Other classroom",
    "其他课堂",
    "[]",
  );
  insertSegment.run(
    otherOwnerSeg,
    c3,
    owner2,
    0,
    "Other owner",
    "其他用户",
    "[]",
  );
  insertSegment.run(
    malformedAnchor,
    c1,
    owner1,
    (pairedCount + ungroupedCount) * 1000,
    "Malformed",
    "跨课堂引用",
    JSON.stringify([malformedAnchor, otherClassroomSeg, otherOwnerSeg]),
  );
  expectedAnchors.set(otherClassroomSeg, null);
  expectedAnchors.set(otherOwnerSeg, null);
  expectedAnchors.set(malformedAnchor, malformedAnchor);
  sqlite.exec("COMMIT");

  const sql = await readFile(anchorMigration.fullPath, "utf8");
  const stmts = sql
    .split("--> statement-breakpoint")
    .map((s) => s.trim())
    .filter(Boolean);
  const alterStmt = stmts.find((s) => /^ALTER\b/i.test(s));
  const backfillStmt = stmts.find((s) => /^UPDATE\b/i.test(s));
  const indexStmt = stmts.find((s) => /^CREATE\s+INDEX\b/i.test(s));
  assert.ok(alterStmt && backfillStmt && indexStmt);

  sqlite.exec(alterStmt);

  // Verify the backfill expands member->anchor once and looks up target rows by unique id.
  const plan = sqlite
    .prepare("EXPLAIN QUERY PLAN " + backfillStmt)
    .all()
    .map((r) => r.detail);
  assert.ok(
    !plan.some((line) => /\bCORRELATED\b/i.test(line)),
    `Backfill must not use a correlated subquery per segment:\n${plan.join("\n")}`,
  );
  assert.ok(
    plan.some((line) => /SEARCH segments USING INDEX segments_id_unique \(id=\?\)/i.test(line)),
    `Backfill must update segments via unique id index:\n${plan.join("\n")}`,
  );

  const startedAt = performance.now();
  const info = sqlite.prepare(backfillStmt).run();
  const elapsedMs = performance.now() - startedAt;
  assert.equal(Number(info.changes), pairedCount + 1);
  assert.ok(
    elapsedMs < 1000,
    `Expected single-pass backfill on ${pairedCount} segments to finish well under 1000ms, took ${elapsedMs.toFixed(1)}ms`,
  );

  sqlite.exec(indexStmt);

  const rows = sqlite
    .prepare("SELECT id, translation_anchor_id FROM segments")
    .all();
  assert.equal(rows.length, expectedAnchors.size);
  for (const row of rows) {
    assert.equal(
      row.translation_anchor_id,
      expectedAnchors.get(row.id),
      `Unexpected translation_anchor_id for ${row.id}`,
    );
  }

  // Re-running the backfill must be a no-op.
  const rerunInfo = sqlite.prepare(backfillStmt).run();
  assert.equal(Number(rerunInfo.changes), 0);

  sqlite.close();
});

test("saveSegments and refineTranslations use zero json_each scans over segments and bounded query counts", async () => {
  const executed = [];
  const sqlite = await createMigratedDb((sql) => executed.push(sql));
  const owner = "bench-owner";
  const c = await store.createClassroom(owner, "Perf Classroom");

  // Seed 200 existing grouped segments
  const seedIds = [];
  for (let i = 0; i < 200; i += 2) {
    const id1 = crypto.randomUUID();
    const id2 = crypto.randomUUID();
    seedIds.push(id1, id2);
    sqlite
      .prepare(
        "INSERT INTO segments(id,classroom_id,owner,offset_ms,english,chinese,translation_group,translation_anchor_id) VALUES (?,?,?,?,?,?,?,?)",
      )
      .run(
        id1,
        c.id,
        owner,
        i * 1000,
        `Seed ${i}`,
        `已有 ${i}`,
        JSON.stringify([id1, id2]),
        id1,
      );
    sqlite
      .prepare(
        "INSERT INTO segments(id,classroom_id,owner,offset_ms,english,chinese,translation_group,translation_anchor_id) VALUES (?,?,?,?,?,?,?,?)",
      )
      .run(id2, c.id, owner, (i + 1) * 1000, `Seed ${i + 1}`, "", "[]", id1);
  }

  // 50-segment save with 25 groups of 2
  const rows = [];
  for (let i = 0; i < 50; i += 2) {
    const id1 = crypto.randomUUID();
    const id2 = crypto.randomUUID();
    rows.push({
      id: id1,
      offset_ms: (200 + i) * 1000,
      english: `Batch ${i}`,
      chinese: `批次译文 ${i}`,
      translation_group: [id1, id2],
    });
    rows.push({
      id: id2,
      offset_ms: (200 + i + 1) * 1000,
      english: `Batch ${i + 1}`,
      chinese: "",
      translation_group: [],
    });
  }

  executed.length = 0;
  await store.saveSegments(owner, c.id, rows);
  const saveQueries = [...executed];
  assert.ok(
    saveQueries.length <= 5,
    `Expected <= 5 SQL statements for 50-segment 25-group saveSegments, got ${saveQueries.length}`,
  );

  // Verify EXPLAIN QUERY PLAN for every query executed by saveSegments
  for (const sql of saveQueries) {
    assert.ok(
      !/json_each\s*\(\s*[a-z_]+\.translation_group\s*\)/i.test(sql),
      `saveSegments query must not run json_each over segments.translation_group: ${sql}`,
    );
    const plan = sqlite
      .prepare("EXPLAIN QUERY PLAN " + sql)
      .all()
      .map((r) => r.detail);
    for (const line of plan) {
      assert.ok(
        !/\bSCAN segments\b/i.test(line),
        `Unexpected full table scan on segments: ${line}\nSQL: ${sql}`,
      );
      assert.ok(
        !/SEARCH segments USING INDEX idx_segments_classroom_(?:seq|anchor) \(classroom_id=\?\)$/i.test(
          line,
        ),
        `Unexpected full-classroom index scan on segments: ${line}\nSQL: ${sql}`,
      );
    }
  }

  // Verify translation_anchor_id was set on all 50 rows
  for (let i = 0; i < rows.length; i += 2) {
    const anchorRow = sqlite
      .prepare("SELECT chinese, translation_group, translation_anchor_id FROM segments WHERE id=?")
      .get(rows[i].id);
    const coveredRow = sqlite
      .prepare("SELECT chinese, translation_group, translation_anchor_id FROM segments WHERE id=?")
      .get(rows[i + 1].id);
    assert.equal(anchorRow.translation_anchor_id, rows[i].id);
    assert.equal(coveredRow.translation_anchor_id, rows[i].id);
    assert.equal(
      anchorRow.translation_group,
      JSON.stringify([rows[i].id, rows[i + 1].id]),
    );
    assert.equal(coveredRow.translation_group, "[]");
  }

  // Run refineTranslations on a 20-segment window
  const windowIds = seedIds.slice(0, 20);
  const expected = [];
  const groups = [];
  for (let i = 0; i < 20; i += 2) {
    expected.push({
      id: windowIds[i],
      chinese: `已有 ${i}`,
      translation_group: [windowIds[i], windowIds[i + 1]],
    });
    expected.push({
      id: windowIds[i + 1],
      chinese: "",
      translation_group: [],
    });
    groups.push({
      ids: [windowIds[i], windowIds[i + 1]],
      translation: `润色 ${i}`,
    });
  }

  executed.length = 0;
  await store.refineTranslations(owner, c.id, expected, groups);
  const refineQueries = [...executed];
  assert.ok(
    refineQueries.length <= 4,
    `Expected <= 4 SQL statements for refineTranslations, got ${refineQueries.length}`,
  );
  for (const sql of refineQueries) {
    assert.ok(
      !/json_each\s*\(\s*[a-z_]+\.translation_group\s*\)/i.test(sql),
      `refineTranslations query must not run json_each over segments.translation_group: ${sql}`,
    );
    const plan = sqlite
      .prepare("EXPLAIN QUERY PLAN " + sql)
      .all()
      .map((r) => r.detail);
    for (const line of plan) {
      assert.ok(
        !/\bSCAN segments\b/i.test(line),
        `Unexpected full table scan on segments: ${line}\nSQL: ${sql}`,
      );
      assert.ok(
        !/SEARCH segments USING INDEX idx_segments_classroom_(?:seq|anchor) \(classroom_id=\?\)$/i.test(
          line,
        ),
        `Unexpected full-classroom index scan on segments: ${line}\nSQL: ${sql}`,
      );
    }
  }

  sqlite.close();
});

test("saveSegments protects covered rows from late drafts, rejects partial overlaps atomically, and handles interleaved global seq", async () => {
  const sqlite = await createMigratedDb();
  const owner = "owner-edge";
  const c1 = await store.createClassroom(owner, "Class A");
  const c2 = await store.createClassroom(owner, "Class B");

  const s1 = {
    id: crypto.randomUUID(),
    offset_ms: 0,
    english: "First",
    chinese: "初译1",
    translation_group: [],
  };
  const s2 = {
    id: crypto.randomUUID(),
    offset_ms: 1000,
    english: "Second",
    chinese: "初译2",
    translation_group: [],
  };
  const s3 = {
    id: crypto.randomUUID(),
    offset_ms: 2000,
    english: "Third",
    chinese: "初译3",
    translation_group: [],
  };
  const s4 = {
    id: crypto.randomUUID(),
    offset_ms: 3000,
    english: "Fourth",
    chinese: "初译4",
    translation_group: [],
  };
  const other = {
    id: crypto.randomUUID(),
    offset_ms: 500,
    english: "Other classroom",
    chinese: "其他课堂",
    translation_group: [],
  };

  // Interleave a segment from c2 between s1 and s2 so global seq is non-consecutive
  await store.saveSegments(owner, c1.id, [s1]);
  await store.saveSegments(owner, c2.id, [other]);
  await store.saveSegments(owner, c1.id, [s2, s3, s4]);

  // Grouping [s1, s2] must succeed despite interleaved global seq
  await store.saveSegments(owner, c1.id, [
    { ...s1, chinese: "合并1-2", translation_group: [s1.id, s2.id] },
  ]);

  // Late draft against s1 and covered s2 must not overwrite chinese
  await store.saveSegments(owner, c1.id, [
    { ...s1, chinese: "迟到1", translation_group: [] },
    { ...s2, chinese: "迟到2", translation_group: [] },
  ]);
  const afterLate = sqlite
    .prepare("SELECT id, chinese, translation_anchor_id FROM segments WHERE classroom_id=? ORDER BY seq")
    .all(c1.id);
  assert.equal(afterLate[0].chinese, "合并1-2");
  assert.equal(afterLate[0].translation_anchor_id, s1.id);
  assert.equal(afterLate[1].chinese, "初译2");
  assert.equal(afterLate[1].translation_anchor_id, s1.id);

  // Batch with one valid group [s3, s4] and one conflicting group [s2, s3] -> Wait, disjoint in request:
  // Use [s3] (valid) + [s2] (conflicts with s1's group): neither may be partially applied!
  await assert.rejects(
    () =>
      store.saveSegments(owner, c1.id, [
        { ...s3, chinese: "独立3", translation_group: [s3.id] },
        { ...s2, chinese: "冲突2", translation_group: [s2.id] },
      ]),
    (err) => err.status === 409,
  );
  const s3Row = sqlite
    .prepare("SELECT chinese, translation_group, translation_anchor_id FROM segments WHERE id=?")
    .get(s3.id);
  assert.equal(s3Row.translation_anchor_id, null);
  assert.equal(s3Row.translation_group, "[]");

  // refineTranslations rejecting when a row's anchor is outside expected
  await assert.rejects(
    () =>
      store.refineTranslations(
        owner,
        c1.id,
        [
          { id: s2.id, chinese: "初译2", translation_group: [] },
          { id: s3.id, chinese: "初译3", translation_group: [] },
        ],
        [{ ids: [s2.id, s3.id], translation: "非法跨组" }],
      ),
    (err) => err.status === 409,
  );

  // refineTranslations splitting [s1, s2] + [s3] into [s1] + [s2, s3] updates translation_anchor_id atomically
  await store.refineTranslations(
    owner,
    c1.id,
    [
      { id: s1.id, chinese: "合并1-2", translation_group: [s1.id, s2.id] },
      { id: s2.id, chinese: "初译2", translation_group: [] },
      { id: s3.id, chinese: "初译3", translation_group: [] },
    ],
    [
      { ids: [s1.id], translation: "拆分1" },
      { ids: [s2.id, s3.id], translation: "重拼2-3" },
    ],
  );
  const afterSplit = sqlite
    .prepare("SELECT id, chinese, translation_group, translation_anchor_id FROM segments WHERE classroom_id=? ORDER BY seq")
    .all(c1.id);
  assert.equal(afterSplit[0].chinese, "拆分1");
  assert.equal(afterSplit[0].translation_group, JSON.stringify([s1.id]));
  assert.equal(afterSplit[0].translation_anchor_id, s1.id);
  assert.equal(afterSplit[1].chinese, "重拼2-3");
  assert.equal(afterSplit[1].translation_group, JSON.stringify([s2.id, s3.id]));
  assert.equal(afterSplit[1].translation_anchor_id, s2.id);
  assert.equal(afterSplit[2].chinese, "");
  assert.equal(afterSplit[2].translation_group, "[]");
  assert.equal(afterSplit[2].translation_anchor_id, s2.id);
  assert.equal(afterSplit[3].translation_anchor_id, null);

  sqlite.close();
});
