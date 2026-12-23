import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function createD1Adapter(sqlite, onQuery, onBatch) {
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
      onBatch?.(stmts.map((s) => ({ sql: s._sql, params: s._params })));
      const results = [];
      sqlite.exec("BEGIN");
      try {
        for (const s of stmts) {
          onQuery?.(s._sql, s._params);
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

async function createMigratedDb(onQuery, onBatch) {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of await migrationFiles()) {
    await execMigration(sqlite, file.fullPath);
  }
  activeDb = createD1Adapter(sqlite, onQuery, onBatch);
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
    saveQueries.length <= 7,
    `Expected <= 7 SQL statements for 50-segment 25-group saveSegments (including 2 bounded FTS5 sync statements), got ${saveQueries.length}`,
  );

  // Verify EXPLAIN QUERY PLAN for every query executed by saveSegments
  let saveUpdateStatements = 0;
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
      assert.ok(
        !/SEARCH segments USING INDEX idx_segments_owner_classroom_seq \(owner=\?\)$/i.test(
          line,
        ),
        `Unexpected full-owner index scan on segments: ${line}\nSQL: ${sql}`,
      );
    }
    if (/\bUPDATE\s+segments\b/i.test(sql)) {
      saveUpdateStatements += 1;
      assert.ok(
        plan.some((line) =>
          /SEARCH segments USING INDEX segments_id_unique \(id=\?\)/i.test(line),
        ),
        `Expected UPDATE segments to probe segments_id_unique by id.\nPlan:\n${plan.join("\n")}\nSQL: ${sql}`,
      );
    }
  }
  assert.ok(
    saveUpdateStatements > 0,
    "Expected saveSegments to execute at least one UPDATE segments statement",
  );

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
    refineQueries.length <= 6,
    `Expected <= 6 SQL statements for refineTranslations (including 2 bounded FTS5 sync statements), got ${refineQueries.length}`,
  );
  let refineUpdateStatements = 0;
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
      assert.ok(
        !/SEARCH segments USING INDEX idx_segments_owner_classroom_seq \(owner=\?\)$/i.test(
          line,
        ),
        `Unexpected full-owner index scan on segments: ${line}\nSQL: ${sql}`,
      );
    }
    if (/\bUPDATE\s+segments\b/i.test(sql)) {
      refineUpdateStatements += 1;
      assert.ok(
        plan.some((line) =>
          /SEARCH segments USING INDEX segments_id_unique \(id=\?\)/i.test(line),
        ),
        `Expected UPDATE segments to probe segments_id_unique by id.\nPlan:\n${plan.join("\n")}\nSQL: ${sql}`,
      );
    }
  }
  assert.ok(
    refineUpdateStatements > 0,
    "Expected refineTranslations to execute at least one UPDATE segments statement",
  );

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

  // Cross-owner and cross-classroom segment updates must match zero rows and throw HTTP 409
  const otherOwner = "owner-other";
  const cOther = await store.createClassroom(otherOwner, "Other Owner Class");
  const foreignSeg = {
    id: crypto.randomUUID(),
    offset_ms: 0,
    english: "Foreign owner segment",
    chinese: "他人译文",
    translation_group: [],
  };
  await store.saveSegments(otherOwner, cOther.id, [foreignSeg]);

  await assert.rejects(
    () =>
      store.saveSegments(owner, c1.id, [
        { ...foreignSeg, chinese: "跨用户篡改", translation_group: [foreignSeg.id] },
      ]),
    (err) => err.status === 409,
  );
  await assert.rejects(
    () =>
      store.saveSegments(owner, c1.id, [
        { ...other, chinese: "跨课堂篡改", translation_group: [other.id] },
      ]),
    (err) => err.status === 409,
  );
  await assert.rejects(
    () =>
      store.refineTranslations(
        owner,
        c1.id,
        [{ id: foreignSeg.id, chinese: foreignSeg.chinese, translation_group: [] }],
        [{ ids: [foreignSeg.id], translation: "跨用户整理" }],
      ),
    (err) => err.status === 409,
  );
  await assert.rejects(
    () =>
      store.refineTranslations(
        owner,
        c1.id,
        [{ id: other.id, chinese: other.chinese, translation_group: [] }],
        [{ ids: [other.id], translation: "跨课堂整理" }],
      ),
    (err) => err.status === 409,
  );

  const foreignAfter = sqlite
    .prepare("SELECT chinese, translation_group, translation_anchor_id FROM segments WHERE id=?")
    .get(foreignSeg.id);
  assert.equal(foreignAfter.chinese, "他人译文");
  assert.equal(foreignAfter.translation_group, "[]");
  assert.equal(foreignAfter.translation_anchor_id, null);

  const otherAfter = sqlite
    .prepare("SELECT chinese, translation_group, translation_anchor_id FROM segments WHERE id=?")
    .get(other.id);
  assert.equal(otherAfter.chinese, "其他课堂");
  assert.equal(otherAfter.translation_group, "[]");
  assert.equal(otherAfter.translation_anchor_id, null);

  sqlite.close();
});

async function createDisposableDiskDb() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lectureflow-store-"));
  const dbPath = path.join(dir, "test.sqlite");
  const sqlite = new DatabaseSync(dbPath);
  for (const file of await migrationFiles()) {
    await execMigration(sqlite, file.fullPath);
  }
  activeDb = createD1Adapter(sqlite);
  return {
    sqlite,
    dbPath,
    reopen() {
      sqlite.close();
      const reopened = new DatabaseSync(dbPath);
      activeDb = createD1Adapter(reopened);
      return reopened;
    },
    async cleanup(conn) {
      try {
        conn?.close();
      } catch {
        // already closed
      }
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("Atomic failure test: rejected saveSegments leaves zero orphan rows and unchanged segments_revision after restart", async () => {
  const ctx = await createDisposableDiskDb();
  let conn = ctx.sqlite;
  try {
    const owner = "owner-atomic";
    const room = await store.createClassroom(owner, "Atomic Batch Class");
    const s1 = {
      id: crypto.randomUUID(),
      offset_ms: 1000,
      english: "First sentence.",
      chinese: "第一句与第二句。",
      translation_group: [],
    };
    const s2 = {
      id: crypto.randomUUID(),
      offset_ms: 2000,
      english: "Second sentence.",
      chinese: "",
      translation_group: [],
    };
    s1.translation_group = [s1.id, s2.id];
    await store.saveSegments(owner, room.id, [s1, s2]);

    const revBefore = conn
      .prepare("SELECT revision, segments_revision FROM classrooms WHERE id=?")
      .get(room.id);
    assert.equal(revBefore.segments_revision, 1);
    assert.equal(revBefore.revision, 0);

    // Case 1: New segment s3 grouped with already-grouped s2 (conflict / out-of-order -> 409)
    const s3 = {
      id: crypto.randomUUID(),
      offset_ms: 3000,
      english: "Third sentence.",
      chinese: "冲突分组。",
      translation_group: [],
    };
    s3.translation_group = [s3.id, s2.id];
    await assert.rejects(
      () => store.saveSegments(owner, room.id, [s3]),
      (err) => err.status === 409,
    );

    // Case 2: Existing s2 attempting to re-group with new s3 -> 409, must not insert s3
    await assert.rejects(
      () =>
        store.saveSegments(owner, room.id, [
          { ...s2, chinese: "抢占分组", translation_group: [s2.id, s3.id] },
          { ...s3, chinese: "", translation_group: [] },
        ]),
      (err) => err.status === 409,
    );

    // Case 3: Duplicate IDs in batch -> 400, must not insert s3
    await assert.rejects(
      () =>
        store.saveSegments(owner, room.id, [
          { ...s3, chinese: "重复1", translation_group: [] },
          { ...s3, chinese: "重复2", translation_group: [] },
        ]),
      (err) => err.status === 400,
    );

    // Case 4: Empty translation text on grouped segment -> 400, must not insert s3
    await assert.rejects(
      () =>
        store.saveSegments(owner, room.id, [
          { ...s3, chinese: "   ", translation_group: [s3.id] },
        ]),
      (err) => err.status === 400,
    );

    // Reopen SQLite file to simulate restart and read back
    conn = ctx.reopen();
    const countS3 = conn
      .prepare("SELECT COUNT(*) AS n FROM segments WHERE id=?")
      .get(s3.id);
    assert.equal(countS3.n, 0);
    const revAfter = conn
      .prepare("SELECT revision, segments_revision FROM classrooms WHERE id=?")
      .get(room.id);
    assert.equal(revAfter.segments_revision, revBefore.segments_revision);
    assert.equal(revAfter.revision, 0);
  } finally {
    await ctx.cleanup(conn);
  }
});

test("Multi-tab sync and resume test: saveSegments bumps segments_revision only and readClassroomPoll detects change after restart", async () => {
  const ctx = await createDisposableDiskDb();
  let conn = ctx.sqlite;
  try {
    const owner = "owner-sync";
    const room = await store.createClassroom(owner, "Multi-tab Class");
    assert.equal(room.revision, 0);
    assert.equal(room.segments_revision, 0);

    const seg = {
      id: crypto.randomUUID(),
      offset_ms: 120000,
      english: "Segment saved in Tab A.",
      chinese: "在标签页 A 保存的片段。",
      translation_group: [],
    };
    await store.saveSegments(owner, room.id, [seg]);

    // Reopen database to simulate restart
    conn = ctx.reopen();
    const row = conn
      .prepare("SELECT revision, segments_revision FROM classrooms WHERE id=?")
      .get(room.id);
    assert.equal(row.segments_revision, 1);
    assert.equal(row.revision, 0);

    // Tab B polling with knownSegmentsRevision = 0 must receive updated classroom state
    const polled = await store.readClassroomPoll(owner, room.id, {
      revision: 0,
      segmentsRevision: 0,
      analysisCount: 0,
      latestAnalysisId: "",
    });
    assert.equal("unchanged" in polled, false);
    assert.equal(polled.classroom.segments_revision, 1);
    assert.equal(polled.classroom.revision, 0);

    // Once Tab B has segmentsRevision = 1, poll returns unchanged
    const settled = await store.readClassroomPoll(owner, room.id, {
      revision: 0,
      segmentsRevision: 1,
      analysisCount: 0,
      latestAnalysisId: "",
    });
    assert.deepEqual(settled, { unchanged: true });

    // Secondary tab loads latest segments and computes resumeBase >= 121000
    const full = await store.readClassroom(owner, room.id, 0, 100);
    const lastOffset = full.segments.at(-1)?.offset_ms;
    assert.equal(lastOffset, 120000);
    const resumeBase = Math.max(lastOffset + 1000, 0);
    assert.ok(resumeBase >= 121000);
  } finally {
    await ctx.cleanup(conn);
  }
});

test("Refinement propagation test: refineTranslations increments segments_revision by 1 while keeping revision unchanged", async () => {
  const ctx = await createDisposableDiskDb();
  let conn = ctx.sqlite;
  try {
    const owner = "owner-refine";
    const room = await store.createClassroom(owner, "Refine Class");
    const s1 = {
      id: crypto.randomUUID(),
      offset_ms: 1000,
      english: "Hello world.",
      chinese: "初译1",
      translation_group: [],
    };
    const s2 = {
      id: crypto.randomUUID(),
      offset_ms: 2000,
      english: "How are you?",
      chinese: "初译2",
      translation_group: [],
    };
    await store.saveSegments(owner, room.id, [s1, s2]);
    const before = conn
      .prepare("SELECT revision, segments_revision FROM classrooms WHERE id=?")
      .get(room.id);
    assert.equal(before.segments_revision, 1);
    assert.equal(before.revision, 0);

    const expected = [
      { id: s1.id, chinese: "初译1", translation_group: [] },
      { id: s2.id, chinese: "初译2", translation_group: [] },
    ];
    const groups = [{ ids: [s1.id, s2.id], translation: "你好世界，你好吗？" }];
    await store.refineTranslations(owner, room.id, expected, groups);

    // Reopen database and verify segments_revision incremented by 1 while revision stayed 0
    conn = ctx.reopen();
    const after = conn
      .prepare("SELECT revision, segments_revision FROM classrooms WHERE id=?")
      .get(room.id);
    assert.equal(after.segments_revision, before.segments_revision + 1);
    assert.equal(after.revision, 0);

    // Idempotent retry must not double-increment segments_revision
    await store.refineTranslations(owner, room.id, expected, groups);
    const afterRetry = conn
      .prepare("SELECT revision, segments_revision FROM classrooms WHERE id=?")
      .get(room.id);
    assert.equal(afterRetry.segments_revision, after.segments_revision);
    assert.equal(afterRetry.revision, 0);
  } finally {
    await ctx.cleanup(conn);
  }
});

test("Note concurrency regression test: saveNotes succeeds without HTTP 409 during concurrent saveSegments", async () => {
  const sqlite = await createMigratedDb();
  try {
    const owner = "owner-notes";
    const room = await store.createClassroom(owner, "Concurrent Notes Class");
    assert.equal(room.revision, 0);
    assert.equal(room.segments_revision, 0);

    // Interleave multiple segment saves before and concurrently with saveNotes
    await store.saveSegments(owner, room.id, [
      {
        id: crypto.randomUUID(),
        offset_ms: 1000,
        english: "Background segment 1",
        chinese: "后台片段 1",
        translation_group: [],
      },
    ]);

    const [savedNotes] = await Promise.all([
      store.saveNotes(owner, room.id, "My draft notes", 0),
      store.saveSegments(owner, room.id, [
        {
          id: crypto.randomUUID(),
          offset_ms: 2000,
          english: "Background segment 2",
          chinese: "后台片段 2",
          translation_group: [],
        },
      ]),
    ]);
    assert.equal(savedNotes.revision, 1);
    assert.equal(savedNotes.notes, "My draft notes");

    const finalState = await store.readClassroom(owner, room.id, 0, 100);
    assert.equal(finalState.classroom.revision, 1);
    assert.equal(finalState.classroom.segments_revision, 2);
    assert.equal(finalState.classroom.notes, "My draft notes");
    assert.equal(finalState.segments.length, 2);
  } finally {
    sqlite.close();
  }
});

test("Drizzle migration 0004 applies cleanly on top of 0000-0003 with zero data backfill and creates covering composite indexes", async () => {
  const files = await migrationFiles();
  const baseMigrations = files.filter((f) => /^000[0-3]_/.test(f.name));
  const indexMigration = files.find((f) => f.name.startsWith("0004_"));
  assert.equal(baseMigrations.length, 4, "Expected migrations 0000 through 0003");
  assert.ok(indexMigration, "Expected 0004 migration file");

  const sql = await readFile(indexMigration.fullPath, "utf8");
  const stmts = sql
    .split("--> statement-breakpoint")
    .map((s) => s.trim())
    .filter(Boolean);
  assert.equal(stmts.length, 4, "Expected exactly 4 CREATE INDEX statements");
  for (const stmt of stmts) {
    assert.match(stmt, /^CREATE INDEX\b/i, `Expected only CREATE INDEX statements, got: ${stmt}`);
  }

  const sqlite = new DatabaseSync(":memory:");
  for (const file of baseMigrations) await execMigration(sqlite, file.fullPath);
  await execMigration(sqlite, indexMigration.fullPath);

  const indexNames = new Set(
    sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type='index'")
      .all()
      .map((r) => r.name),
  );
  for (const expected of [
    "idx_classrooms_owner_active_created",
    "idx_classrooms_owner_trash_deleted",
    "idx_segments_owner_classroom_seq",
    "idx_analyses_owner_classroom_created",
  ]) {
    assert.ok(indexNames.has(expected), `Missing index ${expected}`);
  }

  sqlite.close();
});

test("managedClassrooms batches count and page queries in one round-trip, uses covering indexes with no temp B-tree sort, and handles active, trash, search escaping, and out-of-range offsets", async () => {
  const batches = [];
  const queries = [];
  const sqlite = await createMigratedDb(
    (sql, params) => queries.push({ sql, params }),
    (stmts) => batches.push(stmts),
  );

  const owner = "records-owner";
  const otherOwner = "other-owner";
  const insertClassroom = sqlite.prepare(
    "INSERT INTO classrooms(id,owner,title,created_at,notes,revision,deleted_at) VALUES (?,?,?,?,?,?,?)",
  );
  const insertSegment = sqlite.prepare(
    "INSERT INTO segments(id,classroom_id,owner,offset_ms,english,chinese) VALUES (?,?,?,?,?,?)",
  );
  const insertAnalysis = sqlite.prepare(
    "INSERT INTO analyses(id,classroom_id,owner,title,content,created_at) VALUES (?,?,?,?,?,?)",
  );

  // Seed 35 active classrooms for owner (with tie-breaking on created_at)
  for (let i = 0; i < 35; i++) {
    const id = `active-${String(i).padStart(2, "0")}`;
    // Make active-34 and active-33 share the exact same created_at to test id DESC tie-breaking
    const sec = i === 34 ? 33 : i;
    const createdAt = `2026-01-01T00:00:${String(sec).padStart(2, "0")}.000Z`;
    const title =
      i === 34
        ? "100% Real_World \\ Search"
        : i === 33
          ? "1000 RealXWorld Lecture"
          : `Active Lecture ${i}`;
    insertClassroom.run(
      id,
      owner,
      title,
      createdAt,
      i === 34 ? "Important note" : "",
      i,
      null,
    );
  }

  // Add segments and analyses to active-34 (with >220 char english excerpt)
  const longEnglish = "E".repeat(250);
  insertSegment.run("seg-34-1", "active-34", owner, 0, longEnglish, "长句");
  insertSegment.run("seg-34-2", "active-34", owner, 1000, "Second sentence", "二");
  insertAnalysis.run(
    "ana-34-1",
    "active-34",
    owner,
    "Summary",
    "Content",
    "2026-01-02T00:00:00.000Z",
  );

  // Seed 3 trashed classrooms for owner
  insertClassroom.run(
    "trash-1",
    owner,
    "Trashed Old",
    "2026-01-01T00:00:01.000Z",
    "",
    1,
    "2026-02-01T00:00:01.000Z",
  );
  insertClassroom.run(
    "trash-2",
    owner,
    "Trashed 50%_Match",
    "2026-01-01T00:00:02.000Z",
    "trash notes",
    2,
    "2026-02-01T00:00:05.000Z",
  );
  insertClassroom.run(
    "trash-3",
    owner,
    "Trashed Tie",
    "2026-01-01T00:00:03.000Z",
    "",
    3,
    "2026-02-01T00:00:05.000Z",
  );
  insertSegment.run("seg-trash-2", "trash-2", owner, 0, "Trash excerpt", "译");

  // Seed another owner's classrooms to verify isolation
  insertClassroom.run(
    "other-active",
    otherOwner,
    "100% Real_World \\ Search",
    "2026-03-01T00:00:00.000Z",
    "secret",
    0,
    null,
  );
  insertClassroom.run(
    "other-trash",
    otherOwner,
    "Trashed Other",
    "2026-03-01T00:00:00.000Z",
    "",
    0,
    "2026-03-02T00:00:00.000Z",
  );

  // 1. Active view with empty search
  batches.length = 0;
  queries.length = 0;
  const activePage1 = await store.managedClassrooms(owner, false, "", 0);
  assert.equal(batches.length, 1, "Expected exactly 1 d1.batch round-trip");
  assert.equal(batches[0].length, 2, "Expected count and page statements in batch");
  assert.equal(queries.length, 2, "Expected no extra standalone queries outside batch");
  for (const stmt of batches[0]) {
    assert.ok(
      !/\bLIKE\b/i.test(stmt.sql),
      `Empty search must omit LIKE predicate: ${stmt.sql}`,
    );
  }
  assert.deepEqual(batches[0][0].params, [owner]);
  assert.deepEqual(batches[0][1].params, [owner, 0]);

  // Verify EXPLAIN QUERY PLAN for active view
  const activePlan = sqlite
    .prepare("EXPLAIN QUERY PLAN " + batches[0][1].sql)
    .all(...batches[0][1].params)
    .map((r) => r.detail);
  assert.ok(
    !activePlan.some((line) => /USE TEMP B-TREE FOR ORDER BY/i.test(line)),
    `Active view must not use temp B-tree for ORDER BY:\n${activePlan.join("\n")}`,
  );
  assert.ok(
    activePlan.some((line) => /CO-ROUTINE page/i.test(line)),
    `Active view must materialize/co-routine 30-row page CTE:\n${activePlan.join("\n")}`,
  );
  assert.ok(
    activePlan.some((line) =>
      /SEARCH segments USING COVERING INDEX idx_segments_owner_classroom_seq \(owner=\? AND classroom_id=\?\)/i.test(
        line,
      ),
    ),
    `Active view segment_count must use covering index:\n${activePlan.join("\n")}`,
  );
  assert.ok(
    activePlan.some((line) =>
      /SEARCH analyses USING COVERING INDEX idx_analyses_owner_classroom_created \(owner=\? AND classroom_id=\?\)/i.test(
        line,
      ),
    ),
    `Active view analysis_count must use covering index:\n${activePlan.join("\n")}`,
  );

  assert.equal(activePage1.total, 35);
  assert.equal(activePage1.classrooms.length, 30);
  assert.equal(activePage1.nextOffset, 30);
  // Tie-breaker: active-34 comes before active-33 (same created_at, higher id)
  assert.equal(activePage1.classrooms[0].id, "active-34");
  assert.equal(activePage1.classrooms[1].id, "active-33");
  assert.equal(activePage1.classrooms[0].has_notes, 1);
  assert.equal(activePage1.classrooms[0].segment_count, 2);
  assert.equal(activePage1.classrooms[0].analysis_count, 1);
  assert.equal(activePage1.classrooms[0].excerpt, "E".repeat(220));
  assert.equal(activePage1.classrooms[1].has_notes, 0);
  assert.equal(activePage1.classrooms[1].segment_count, 0);
  assert.equal(activePage1.classrooms[1].analysis_count, 0);
  assert.equal(activePage1.classrooms[1].excerpt, null);

  // Page 2 of active view
  const activePage2 = await store.managedClassrooms(owner, false, "", 30);
  assert.equal(activePage2.total, 35);
  assert.equal(activePage2.classrooms.length, 5);
  assert.equal(activePage2.nextOffset, null);
  assert.equal(activePage2.classrooms[0].id, "active-04");
  assert.equal(activePage2.classrooms[4].id, "active-00");

  // 2. Out-of-range offset preserves accurate total and null nextOffset
  const outOfRange = await store.managedClassrooms(owner, false, "", 60);
  assert.equal(outOfRange.total, 35);
  assert.deepEqual(outOfRange.classrooms, []);
  assert.equal(outOfRange.nextOffset, null);

  // 3. Trash view with empty search + EXPLAIN QUERY PLAN
  batches.length = 0;
  queries.length = 0;
  const trashPage = await store.managedClassrooms(owner, true, "", 0);
  assert.equal(batches.length, 1);
  assert.equal(batches[0].length, 2);
  const trashPlan = sqlite
    .prepare("EXPLAIN QUERY PLAN " + batches[0][1].sql)
    .all(...batches[0][1].params)
    .map((r) => r.detail);
  assert.ok(
    !trashPlan.some((line) => /USE TEMP B-TREE FOR ORDER BY/i.test(line)),
    `Trash view must not use temp B-tree for ORDER BY:\n${trashPlan.join("\n")}`,
  );
  assert.ok(
    trashPlan.some((line) => /CO-ROUTINE page/i.test(line)),
    `Trash view must co-routine 30-row page CTE:\n${trashPlan.join("\n")}`,
  );
  assert.ok(
    trashPlan.some((line) =>
      /SEARCH segments USING COVERING INDEX idx_segments_owner_classroom_seq \(owner=\? AND classroom_id=\?\)/i.test(
        line,
      ),
    ),
    `Trash view segment_count must use covering index:\n${trashPlan.join("\n")}`,
  );
  assert.ok(
    trashPlan.some((line) =>
      /SEARCH analyses USING COVERING INDEX idx_analyses_owner_classroom_created \(owner=\? AND classroom_id=\?\)/i.test(
        line,
      ),
    ),
    `Trash view analysis_count must use covering index:\n${trashPlan.join("\n")}`,
  );

  assert.equal(trashPage.total, 3);
  assert.equal(trashPage.nextOffset, null);
  assert.deepEqual(
    trashPage.classrooms.map((c) => c.id),
    ["trash-3", "trash-2", "trash-1"],
  );
  assert.equal(trashPage.classrooms[1].has_notes, 1);
  assert.equal(trashPage.classrooms[1].segment_count, 1);
  assert.equal(trashPage.classrooms[1].excerpt, "Trash excerpt");

  // 4. Non-empty search with %, _, and \ (FTS5 for >=3 chars, LIKE ESCAPE '\' for <3 chars)
  // Index raw-SQL seeded classroom titles into FTS5
  sqlite.exec(
    "INSERT INTO classroom_search_fts(owner,classroom_id,source_type,source_id,offset_ms,content) SELECT owner,id,'title',id,NULL,title FROM classrooms WHERE length(trim(title))>0",
  );
  batches.length = 0;
  const escapedActive = await store.managedClassrooms(
    owner,
    false,
    "100% Real_World \\",
    0,
  );
  assert.equal(batches.length, 1);
  assert.match(batches[0][0].sql, /FROM classroom_search_fts/);
  assert.equal(escapedActive.total, 1);
  assert.deepEqual(
    escapedActive.classrooms.map((c) => c.id),
    ["active-34"],
  );
  assert.equal(escapedActive.classrooms[0].match_count, 1);
  assert.equal(escapedActive.classrooms[0].matches?.[0]?.source, "title");

  // Short (<3 chars) query uses escaped LIKE fallback so % and _ stay literal
  batches.length = 0;
  const escapedShort = await store.managedClassrooms(owner, true, "%_", 0);
  assert.equal(batches.length, 1);
  assert.match(batches[0][0].sql, /LIKE \? ESCAPE '\\'/);
  assert.equal(escapedShort.total, 1);
  assert.deepEqual(
    escapedShort.classrooms.map((c) => c.id),
    ["trash-2"],
  );

  const escapedTrash = await store.managedClassrooms(owner, true, "50%_", 0);
  assert.equal(escapedTrash.total, 1);
  assert.deepEqual(
    escapedTrash.classrooms.map((c) => c.id),
    ["trash-2"],
  );

  sqlite.close();
});

test("existing classrooms upgraded from 0004 to 0005 paginate cleanly with consistent segment writes, revision increments, and atomic rollback", async () => {
  const store = await loadClassroomStore();
  const files = await migrationFiles();
  const preUpgrade = files.filter((f) => /^000[0-4]_/.test(f.name));
  const upgrade0005 = files.find((f) => f.name.startsWith("0005_"));
  assert.equal(preUpgrade.length, 5, "Expected migrations 0000 through 0004");
  assert.ok(upgrade0005, "Expected 0005 segments_revision migration");

  const sqlite = new DatabaseSync(":memory:");
  for (const file of preUpgrade) await execMigration(sqlite, file.fullPath);

  const owner = "upgrade-owner";
  const insertRoom = sqlite.prepare(
    "INSERT INTO classrooms(id,owner,title,created_at,notes,revision,deleted_at) VALUES (?,?,?,?,?,?,?)",
  );
  for (let i = 1; i <= 35; i++) {
    const id = `legacy-${String(i).padStart(2, "0")}`;
    const createdAt = new Date(Date.UTC(2026, 0, 1, i)).toISOString();
    insertRoom.run(id, owner, `Legacy Lecture ${i}`, createdAt, i === 35 ? "has note" : "", 0, null);
  }
  sqlite
    .prepare(
      "INSERT INTO segments(id,classroom_id,owner,offset_ms,english,chinese,translation_group,translation_anchor_id) VALUES (?,?,?,?,?,?,?,?)",
    )
    .run("seg-legacy-1", "legacy-35", owner, 1000, "Legacy opening.", "旧版开场。", "[]", null);
  sqlite
    .prepare(
      "INSERT INTO segments(id,classroom_id,owner,offset_ms,english,chinese,translation_group,translation_anchor_id) VALUES (?,?,?,?,?,?,?,?)",
    )
    .run(
      "seg-legacy-2",
      "legacy-35",
      owner,
      2000,
      "Legacy second.",
      "旧版第二句。",
      JSON.stringify(["seg-legacy-2"]),
      "seg-legacy-2",
    );

  // Upgrade existing DB with 0005 segments_revision migration
  await execMigration(sqlite, upgrade0005.fullPath);
  activeDb = createD1Adapter(sqlite);

  // Verify batched pagination still works on upgraded classrooms with segments_revision = 0
  const page1 = await store.managedClassrooms(owner, false, "", 0);
  assert.equal(page1.total, 35);
  assert.equal(page1.classrooms.length, 30);
  assert.equal(page1.nextOffset, 30);
  const upgradedTarget = page1.classrooms.find((c) => c.id === "legacy-35");
  assert.ok(upgradedTarget);
  assert.equal(upgradedTarget.segments_revision, 0);
  assert.equal(upgradedTarget.segment_count, 2);
  assert.equal(upgradedTarget.has_notes, 1);

  const page2 = await store.managedClassrooms(owner, false, "", 30);
  assert.equal(page2.total, 35);
  assert.equal(page2.classrooms.length, 5);
  assert.equal(page2.nextOffset, null);

  // Verify valid segment write increments segments_revision while keeping revision unchanged
  await store.saveSegments(owner, "legacy-35", [
    {
      id: "seg-legacy-3",
      offset_ms: 3000,
      english: "Upgraded third.",
      chinese: "升级后第三句。",
      translation_group: [],
    },
  ]);
  const afterWrite = await store.readClassroom(owner, "legacy-35", 0, 100);
  assert.equal(afterWrite.classroom.segments_revision, 1);
  assert.equal(afterWrite.classroom.revision, 0);
  assert.equal(afterWrite.segments.length, 3);

  // Verify conflicting grouped write rolls back atomically with no orphan row or revision bump
  await assert.rejects(
    store.saveSegments(owner, "legacy-35", [
      {
        id: "seg-legacy-4",
        offset_ms: 4000,
        english: "Should roll back.",
        chinese: "冲突分组。",
        translation_group: ["seg-legacy-2", "seg-legacy-4"],
      },
    ]),
    (err) => err?.status === 400 || err?.status === 409,
  );
  const afterRollback = await store.readClassroom(owner, "legacy-35", 0, 100);
  assert.equal(afterRollback.classroom.segments_revision, 1);
  assert.equal(afterRollback.classroom.revision, 0);
  assert.equal(afterRollback.segments.length, 3);
  assert.equal(
    afterRollback.segments.some((s) => s.id === "seg-legacy-4"),
    false,
  );

  sqlite.close();
});

test("readClassroom keeps multi-fragment translation_groups intact across limit=100 and tiny custom page boundaries", async () => {
  const executed = [];
  const sqlite = await createMigratedDb((sql) => executed.push(sql));
  const owner = "pagination-owner";
  const c = await store.createClassroom(owner, "Boundary Classroom");

  // Seed 105 segments with a 3-fragment group crossing the limit=100 boundary at seq 100, 101, 102
  const allSegments = [];
  for (let i = 1; i <= 105; i++) {
    allSegments.push({
      id: `seg-${String(i).padStart(3, "0")}`,
      offset_ms: i * 1000,
      english:
        i === 100
          ? "This is non-"
          : i === 101
            ? "convex optimization"
            : i === 102
              ? ", without constraints."
              : `Sentence ${i}.`,
      chinese: i === 100 ? "这是无约束非凸优化。" : i === 101 || i === 102 ? "" : `句子 ${i}。`,
      translation_group:
        i === 100 ? ["seg-100", "seg-101", "seg-102"] : [],
    });
  }
  await store.saveSegments(owner, c.id, allSegments.slice(0, 50));
  await store.saveSegments(owner, c.id, allSegments.slice(50, 99));
  await store.saveSegments(owner, c.id, allSegments.slice(99));

  // Page 1 (limit=100) must extend to include seg-101 and seg-102 so the 3-fragment group stays intact
  const page1 = await store.readClassroom(owner, c.id, 0, 100, true);
  assert.equal(page1.segments.length, 102);
  assert.deepEqual(
    page1.segments.slice(-3).map((s) => s.id),
    ["seg-100", "seg-101", "seg-102"],
  );
  assert.deepEqual(page1.segments[99].translation_group, [
    "seg-100",
    "seg-101",
    "seg-102",
  ]);
  assert.equal(page1.nextCursor, page1.segments[101].seq);

  // Page 2 resumes cleanly right after seg-102 with no duplicates or omissions
  const page2 = await store.readClassroom(owner, c.id, page1.nextCursor, 100, false);
  assert.deepEqual(
    page2.segments.map((s) => s.id),
    ["seg-103", "seg-104", "seg-105"],
  );
  assert.equal(page2.nextCursor, null);

  // Raw SQLite english columns must remain untouched
  const rawGroupRows = sqlite
    .prepare("SELECT id, english FROM segments WHERE id IN ('seg-100', 'seg-101', 'seg-102') ORDER BY seq")
    .all()
    .map((r) => ({ id: r.id, english: r.english }));
  assert.deepEqual(rawGroupRows, [
    { id: "seg-100", english: "This is non-" },
    { id: "seg-101", english: "convex optimization" },
    { id: "seg-102", english: ", without constraints." },
  ]);

  // Also test anchor at seq 99 covering [99, 100, 101] when group ends at the exact end of classroom
  const c2 = await store.createClassroom(owner, "Tail Group Classroom");
  const tailSegments = [];
  for (let i = 1; i <= 101; i++) {
    tailSegments.push({
      id: `tail-${String(i).padStart(3, "0")}`,
      offset_ms: i * 1000,
      english: `Tail ${i}`,
      chinese: i === 99 ? "尾部合并译文" : i >= 100 ? "" : `尾部 ${i}`,
      translation_group:
        i === 99 ? ["tail-099", "tail-100", "tail-101"] : [],
    });
  }
  await store.saveSegments(owner, c2.id, tailSegments.slice(0, 50));
  await store.saveSegments(owner, c2.id, tailSegments.slice(50, 98));
  await store.saveSegments(owner, c2.id, tailSegments.slice(98));

  const tailPage = await store.readClassroom(owner, c2.id, 0, 100, true);
  assert.equal(tailPage.segments.length, 101);
  assert.deepEqual(
    tailPage.segments.slice(-3).map((s) => s.id),
    ["tail-099", "tail-100", "tail-101"],
  );
  assert.equal(tailPage.nextCursor, null);

  // Edge case: single translation_group larger than tiny custom page size (limit=2, group size=4)
  const c3 = await store.createClassroom(owner, "Tiny Limit Classroom");
  await store.saveSegments(owner, c3.id, [
    {
      id: "g1",
      offset_ms: 0,
      english: "Part 1",
      chinese: "完整四段译文",
      translation_group: ["g1", "g2", "g3", "g4"],
    },
    { id: "g2", offset_ms: 1000, english: "Part 2", chinese: "", translation_group: [] },
    { id: "g3", offset_ms: 2000, english: "Part 3", chinese: "", translation_group: [] },
    { id: "g4", offset_ms: 3000, english: "Part 4", chinese: "", translation_group: [] },
    { id: "g5", offset_ms: 4000, english: "After group", chinese: "组后内容", translation_group: [] },
  ]);

  const tinyPage1 = await store.readClassroom(owner, c3.id, 0, 2, false);
  assert.deepEqual(
    tinyPage1.segments.map((s) => s.id),
    ["g1", "g2", "g3", "g4"],
  );
  assert.equal(tinyPage1.nextCursor, tinyPage1.segments[3].seq);

  const tinyPage2 = await store.readClassroom(owner, c3.id, tinyPage1.nextCursor, 2, false);
  assert.deepEqual(
    tinyPage2.segments.map((s) => s.id),
    ["g5"],
  );
  assert.equal(tinyPage2.nextCursor, null);

  sqlite.close();
});

test("interleaved concurrent saveSegments prevents partial inserts when group conflict occurs between pre-check and d1.batch", async () => {
  const sqlite = await createMigratedDb();
  const owner = "concurrent-owner";
  const c = await store.createClassroom(owner, "Concurrent Batch Classroom");

  // Seed ungrouped segment `a` (segments_revision becomes 1)
  const a = crypto.randomUUID();
  const b = crypto.randomUUID();
  await store.saveSegments(owner, c.id, [
    {
      id: a,
      offset_ms: 0,
      english: "First sentence.",
      chinese: "",
      translation_group: [],
    },
  ]);

  const initial = await store.readClassroom(owner, c.id, 0, 100);
  assert.equal(initial.classroom.segments_revision, 1);
  assert.equal(initial.segments.length, 1);

  // Wrap d1.batch so that right before Request A executes its batch (after A's pre-checks),
  // Request B commits an independent group [a] (segments_revision becomes 2).
  const baseAdapter = activeDb;
  let interleaved = false;
  let snapshotAfterB = null;
  activeDb = {
    prepare: baseAdapter.prepare.bind(baseAdapter),
    async batch(stmts) {
      if (!interleaved) {
        interleaved = true;
        await store.saveSegments(owner, c.id, [
          {
            id: a,
            offset_ms: 0,
            english: "First sentence.",
            chinese: "第一句独立译文。",
            translation_group: [a],
          },
        ]);
        snapshotAfterB = await store.readClassroom(owner, c.id, 0, 100);
        assert.equal(snapshotAfterB.classroom.segments_revision, 2);
        assert.deepEqual(
          snapshotAfterB.segments.map((s) => s.id),
          [a],
        );
      }
      return baseAdapter.batch(stmts);
    },
  };

  // Request A attempts to merge existing `a` with new `b` as group [a, b]
  await assert.rejects(
    store.saveSegments(owner, c.id, [
      {
        id: a,
        offset_ms: 0,
        english: "First sentence.",
        chinese: "合并译文。",
        translation_group: [a, b],
      },
      {
        id: b,
        offset_ms: 1000,
        english: "Second sentence.",
        chinese: "",
        translation_group: [],
      },
    ]),
    (err) => err?.status === 409,
  );
  assert.equal(interleaved, true);
  assert.ok(snapshotAfterB);

  // Restore adapter and verify classroom data and segments_revision match Request B's commit exactly
  activeDb = baseAdapter;
  const afterConflict = await store.readClassroom(owner, c.id, 0, 100);
  assert.equal(
    afterConflict.classroom.segments_revision,
    snapshotAfterB.classroom.segments_revision,
  );
  assert.equal(afterConflict.classroom.segments_revision, 2);
  assert.deepEqual(afterConflict.segments, snapshotAfterB.segments);
  const rawCountB = sqlite
    .prepare("SELECT COUNT(*) AS n FROM segments WHERE id=?")
    .get(b);
  assert.equal(rawCountB.n, 0, "Segment b must not be inserted on 409 conflict");

  // Also test interleaved concurrent insertion after `a` breaking adjacency for mixed group [d, e]
  const c2 = await store.createClassroom(owner, "Concurrent Tail Classroom");
  const d = crypto.randomUUID();
  const e = crypto.randomUUID();
  const intruder = crypto.randomUUID();
  await store.saveSegments(owner, c2.id, [
    {
      id: d,
      offset_ms: 0,
      english: "Existing tail.",
      chinese: "",
      translation_group: [],
    },
  ]);

  let tailInterleaved = false;
  let tailSnapshotAfterB = null;
  activeDb = {
    prepare: baseAdapter.prepare.bind(baseAdapter),
    async batch(stmts) {
      if (!tailInterleaved) {
        tailInterleaved = true;
        await store.saveSegments(owner, c2.id, [
          {
            id: intruder,
            offset_ms: 500,
            english: "Concurrent segment.",
            chinese: "并发插入。",
            translation_group: [],
          },
        ]);
        tailSnapshotAfterB = await store.readClassroom(owner, c2.id, 0, 100);
        assert.equal(tailSnapshotAfterB.classroom.segments_revision, 2);
      }
      return baseAdapter.batch(stmts);
    },
  };

  await assert.rejects(
    store.saveSegments(owner, c2.id, [
      {
        id: d,
        offset_ms: 0,
        english: "Existing tail.",
        chinese: "跨段合并。",
        translation_group: [d, e],
      },
      {
        id: e,
        offset_ms: 1000,
        english: "New segment.",
        chinese: "",
        translation_group: [],
      },
    ]),
    (err) => err?.status === 409,
  );
  assert.equal(tailInterleaved, true);
  assert.ok(tailSnapshotAfterB);

  activeDb = baseAdapter;
  const afterTailConflict = await store.readClassroom(owner, c2.id, 0, 100);
  assert.equal(afterTailConflict.classroom.segments_revision, 2);
  assert.deepEqual(afterTailConflict.segments, tailSnapshotAfterB.segments);
  const rawCountE = sqlite
    .prepare("SELECT COUNT(*) AS n FROM segments WHERE id=?")
    .get(e);
  assert.equal(rawCountE.n, 0, "Segment e must not be inserted on tail conflict");

  // Also test interleaved concurrent insertion when all group members are brand new at pre-check time:
  // 1. Empty classroom: Request A prepares [a(0ms), b(1000ms)] with a.translation_group = [a, b].
  // 2. Before A calls d1.batch, Request B commits ungrouped [a(0ms), x(500ms)].
  // 3. Request A must reject with 409, preserve B's segments [a, x] and segments_revision=1, and not insert b.
  const c3 = await store.createClassroom(owner, "Concurrent All-New Group Classroom");
  const aNew = crypto.randomUUID();
  const bNew = crypto.randomUUID();
  const xMid = crypto.randomUUID();

  let allNewInterleaved = false;
  let allNewSnapshotAfterB = null;
  activeDb = {
    prepare: baseAdapter.prepare.bind(baseAdapter),
    async batch(stmts) {
      if (!allNewInterleaved) {
        allNewInterleaved = true;
        await store.saveSegments(owner, c3.id, [
          {
            id: aNew,
            offset_ms: 0,
            english: "First concurrent sentence.",
            chinese: "并发第一句。",
            translation_group: [],
          },
          {
            id: xMid,
            offset_ms: 500,
            english: "Interleaved middle sentence.",
            chinese: "并发中间句。",
            translation_group: [],
          },
        ]);
        allNewSnapshotAfterB = await store.readClassroom(owner, c3.id, 0, 100);
        assert.equal(allNewSnapshotAfterB.classroom.segments_revision, 1);
        assert.deepEqual(
          allNewSnapshotAfterB.segments.map((s) => s.id),
          [aNew, xMid],
        );
      }
      return baseAdapter.batch(stmts);
    },
  };

  await assert.rejects(
    store.saveSegments(owner, c3.id, [
      {
        id: aNew,
        offset_ms: 0,
        english: "First concurrent sentence.",
        chinese: "整组译文。",
        translation_group: [aNew, bNew],
      },
      {
        id: bNew,
        offset_ms: 1000,
        english: "Second concurrent sentence.",
        chinese: "",
        translation_group: [],
      },
    ]),
    (err) => err?.status === 409,
  );
  assert.equal(allNewInterleaved, true);
  assert.ok(allNewSnapshotAfterB);

  activeDb = baseAdapter;
  const afterAllNewConflict = await store.readClassroom(owner, c3.id, 0, 100);
  assert.equal(
    afterAllNewConflict.classroom.segments_revision,
    allNewSnapshotAfterB.classroom.segments_revision,
  );
  assert.equal(afterAllNewConflict.classroom.segments_revision, 1);
  assert.deepEqual(afterAllNewConflict.segments, allNewSnapshotAfterB.segments);
  const rawCountBNew = sqlite
    .prepare("SELECT COUNT(*) AS n FROM segments WHERE id=?")
    .get(bNew);
  assert.equal(
    rawCountBNew.n,
    0,
    "Segment b must not be inserted when an expected-new group member already exists at batch time",
  );

  sqlite.close();
});

test("Drizzle migration 0008 backfills existing classrooms, notes, segments, and analyses into FTS5 idempotently", async () => {
  const files = await migrationFiles();
  const preFts = files.filter((f) => !f.name.startsWith("0008_"));
  const ftsMigration = files.find((f) => f.name.startsWith("0008_"));
  assert.ok(ftsMigration, "Expected 0008 FTS5 migration file");

  const sqlite = new DatabaseSync(":memory:");
  for (const file of preFts) await execMigration(sqlite, file.fullPath);

  const owner = "backfill-owner";
  const otherOwner = "other-backfill-owner";
  const now = "2026-06-01T10:00:00.000Z";
  sqlite
    .prepare(
      "INSERT INTO classrooms(id,owner,title,created_at,notes) VALUES (?,?,?,?,?)",
    )
    .run(
      "cls-1",
      owner,
      "CS229 Neural Networks",
      now,
      "Remember chain rule for backpropagation.",
    );
  sqlite
    .prepare(
      "INSERT INTO segments(id,classroom_id,owner,offset_ms,english,chinese) VALUES (?,?,?,?,?,?)",
    )
    .run(
      "seg-1",
      "cls-1",
      owner,
      862000,
      "We compute gradients through backpropagation across layers.",
      "我们通过反向传播计算每一层的梯度。",
    );
  sqlite
    .prepare(
      "INSERT INTO analyses(id,classroom_id,owner,title,content,created_at) VALUES (?,?,?,?,?,?)",
    )
    .run(
      "ana-1",
      "cls-1",
      owner,
      "Lecture Summary",
      "Key takeaway: backpropagation stabilizes training.",
      now,
    );
  sqlite
    .prepare(
      "INSERT INTO classrooms(id,owner,title,created_at,notes) VALUES (?,?,?,?,?)",
    )
    .run("cls-other", otherOwner, "Other Backpropagation", now, "Secret notes");

  // Apply 0008 migration on pre-populated DB
  await execMigration(sqlite, ftsMigration.fullPath);
  activeDb = createD1Adapter(sqlite);

  const enResult = await store.managedClassrooms(
    owner,
    false,
    "backpropagation",
    0,
    "all",
  );
  assert.equal(enResult.total, 1);
  assert.equal(enResult.classrooms[0].id, "cls-1");
  assert.equal(enResult.classrooms[0].match_count, 3);
  assert.equal(enResult.classrooms[0].matches.length, 3);
  assert.equal(enResult.classrooms[0].matches[0].source, "english");
  assert.equal(enResult.classrooms[0].matches[0].offset_ms, 862000);

  const zhResult = await store.managedClassrooms(
    owner,
    false,
    "反向传播",
    0,
    "transcript",
  );
  assert.equal(zhResult.total, 1);
  assert.equal(zhResult.classrooms[0].matches[0].source, "chinese");
  assert.equal(zhResult.classrooms[0].matches[0].offset_ms, 862000);

  // Re-running 0008 migration is idempotent (no duplicate FTS rows)
  await execMigration(sqlite, ftsMigration.fullPath);
  const afterRerun = await store.managedClassrooms(
    owner,
    false,
    "backpropagation",
    0,
    "all",
  );
  assert.equal(afterRerun.classrooms[0].match_count, 3);

  sqlite.close();
});

test("FTS5 cross-class search stays synchronized across all store mutations, supports scopes, ranking, short-query fallback, and owner/trash isolation", async () => {
  const sqlite = await createMigratedDb();
  const ownerA = "student-a";
  const ownerB = "student-b";

  // 1. Create classrooms and verify FTS5 indexing on create + rename + notes + segments + refine + analysis
  const c1 = await store.createClassroom(ownerA, "CS229 Lecture 4");
  const c2 = await store.createClassroom(ownerA, "Optimization Seminar");
  const c3 = await store.createClassroom(ownerA, "Review Session");
  const cOther = await store.createClassroom(
    ownerB,
    "Backpropagation Private Class",
  );

  // Rename c1
  const c1Renamed = await store.renameClassroom(
    ownerA,
    c1.id,
    "CS229 Lecture 4: Neural Networks",
    0,
  );
  assert.equal(
    (await store.managedClassrooms(ownerA, false, "Neural Networks", 0)).total,
    1,
  );
  assert.equal(
    (await store.managedClassrooms(ownerA, false, "Lecture 4: Neural", 0))
      .total,
    1,
  );

  // Save notes on c2
  await store.saveNotes(
    ownerA,
    c2.id,
    "Compare momentum and Adam during backpropagation convergence. 梯度下降很关键。",
    0,
  );

  // Save segments on c1 (multiple matches so c1 outranks c2 & c3)
  const s1 = crypto.randomUUID();
  const s2 = crypto.randomUUID();
  const s3 = crypto.randomUUID();
  const s4 = crypto.randomUUID();
  await store.saveSegments(ownerA, c1.id, [
    {
      id: s1,
      offset_ms: 862000,
      english:
        "We compute the gradient through backpropagation across each hidden layer.",
      chinese: "我们通过反向传播（backpropagation）计算每一隐藏层的梯度。",
      translation_group: [],
    },
    {
      id: s2,
      offset_ms: 910000,
      english: "Backpropagation requires caching activations from forward pass.",
      chinese: "前向传播需要缓存激活值。",
      translation_group: [],
    },
    {
      id: s3,
      offset_ms: 950000,
      english: "Gradient clipping prevents exploding gradients in RNNs.",
      chinese: "梯度裁剪可以防止循环网络中的梯度爆炸。",
      translation_group: [],
    },
    {
      id: s4,
      offset_ms: 990000,
      english: "Another mention of backpropagation in deep networks.",
      chinese: "深度网络中的反向传播示例。",
      translation_group: [],
    },
  ]);

  // Save analysis on c3
  await store.saveAnalysis(
    ownerA,
    c3.id,
    crypto.randomUUID(),
    "ML Review Summary",
    "本节重点回顾了链式法则与 backpropagation 在多层感知机中的梯度推导。",
  );

  // Save content for ownerB to verify owner isolation
  await store.saveNotes(
    ownerB,
    cOther.id,
    "Other owner backpropagation secret note.",
    0,
  );

  // 2. Cross-class English search: returns c1, c2, c3 ranked with c1 first (most matches), max 3 snippets
  const allMatches = await store.managedClassrooms(
    ownerA,
    false,
    "backpropagation",
    0,
    "all",
  );
  assert.equal(allMatches.total, 3);
  assert.equal(allMatches.classrooms[0].id, c1.id);
  assert.equal(allMatches.classrooms[0].match_count, 4);
  assert.equal(
    allMatches.classrooms[0].matches.length,
    3,
    "Snippets per classroom must be capped at 3",
  );
  assert.ok(
    allMatches.classrooms.every((c) => c.id !== cOther.id),
    "Owner isolation must exclude other owner classrooms",
  );

  // 3. Scope filtering narrows cleanly
  const transcriptOnly = await store.managedClassrooms(
    ownerA,
    false,
    "backpropagation",
    0,
    "transcript",
  );
  assert.deepEqual(
    transcriptOnly.classrooms.map((c) => c.id),
    [c1.id],
  );
  assert.ok(
    transcriptOnly.classrooms[0].matches.every(
      (m) =>
        (m.source === "english" || m.source === "chinese") &&
        typeof m.offset_ms === "number",
    ),
  );

  const notesOnly = await store.managedClassrooms(
    ownerA,
    false,
    "backpropagation",
    0,
    "notes",
  );
  assert.deepEqual(
    notesOnly.classrooms.map((c) => c.id),
    [c2.id],
  );
  assert.equal(notesOnly.classrooms[0].matches[0].source, "notes");
  assert.equal(notesOnly.classrooms[0].matches[0].offset_ms, null);

  const summaryOnly = await store.managedClassrooms(
    ownerA,
    false,
    "backpropagation",
    0,
    "summary",
  );
  assert.deepEqual(
    summaryOnly.classrooms.map((c) => c.id),
    [c3.id],
  );
  assert.equal(summaryOnly.classrooms[0].matches[0].source, "summary");
  assert.equal(summaryOnly.classrooms[0].matches[0].offset_ms, null);

  // 4. Translation refinement updates FTS5 index (old Chinese removed, new Chinese indexed)
  await store.refineTranslations(
    ownerA,
    c1.id,
    [
      {
        id: s2,
        chinese: "前向传播需要缓存激活值。",
        translation_group: [],
      },
    ],
    [{ ids: [s2], translation: "更新后的特征缓存机制。" }],
  );
  assert.equal(
    (await store.managedClassrooms(ownerA, false, "特征缓存机制", 0, "transcript"))
      .total,
    1,
  );
  assert.equal(
    (await store.managedClassrooms(ownerA, false, "缓存激活值", 0, "transcript"))
      .total,
    0,
  );

  // 5. Short-query (< 3 chars) CJK and English fallback
  const shortCjk = await store.managedClassrooms(ownerA, false, "梯度", 0, "all");
  assert.equal(shortCjk.total, 3);
  assert.ok(
    shortCjk.classrooms.every(
      (c) => c.match_count >= 1 && c.matches.length >= 1,
    ),
  );
  const shortCjkNotes = await store.managedClassrooms(
    ownerA,
    false,
    "梯度",
    0,
    "notes",
  );
  assert.deepEqual(
    shortCjkNotes.classrooms.map((c) => c.id),
    [c2.id],
  );

  const singleChar = await store.managedClassrooms(
    ownerA,
    false,
    "剪",
    0,
    "transcript",
  );
  assert.deepEqual(
    singleChar.classrooms.map((c) => c.id),
    [c1.id],
  );
  assert.equal(singleChar.classrooms[0].matches[0].offset_ms, 950000);

  // 6. Active vs Trash boundary isolation on soft-delete and restore
  await store.deleteClassroom(ownerA, c1.id, c1Renamed.revision);
  const activeAfterDelete = await store.managedClassrooms(
    ownerA,
    false,
    "backpropagation",
    0,
    "all",
  );
  assert.equal(activeAfterDelete.total, 2);
  assert.ok(!activeAfterDelete.classrooms.some((c) => c.id === c1.id));

  const trashAfterDelete = await store.managedClassrooms(
    ownerA,
    true,
    "backpropagation",
    0,
    "all",
  );
  assert.deepEqual(
    trashAfterDelete.classrooms.map((c) => c.id),
    [c1.id],
  );
  assert.ok(trashAfterDelete.classrooms[0].matches.length > 0);

  // Short-query trash search also respects deleted_at boundary
  const shortTrash = await store.managedClassrooms(
    ownerA,
    true,
    "剪",
    0,
    "transcript",
  );
  assert.deepEqual(
    shortTrash.classrooms.map((c) => c.id),
    [c1.id],
  );
  assert.equal(
    (await store.managedClassrooms(ownerA, false, "剪", 0, "transcript")).total,
    0,
  );

  // Restore moves c1 back into active search
  await store.restoreClassroom(ownerA, c1.id);
  assert.equal(
    (await store.managedClassrooms(ownerA, false, "backpropagation", 0, "all"))
      .total,
    3,
  );
  assert.equal(
    (await store.managedClassrooms(ownerA, true, "backpropagation", 0, "all"))
      .total,
    0,
  );

  sqlite.close();
});

