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

  const typesSrc = await readFile(
    path.join(root, "lib/classroom-types.ts"),
    "utf8",
  );
  const typesJs = ts.transpileModule(typesSrc, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
    },
  }).outputText;
  const typesUrl =
    "data:text/javascript;base64," + Buffer.from(typesJs).toString("base64");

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
    .replaceAll('"./classroom-types"', JSON.stringify(typesUrl))
    .replaceAll("'./classroom-types'", JSON.stringify(typesUrl))
    .replaceAll('"./semantic-translation"', JSON.stringify(semanticUrl))
    .replaceAll("'./semantic-translation'", JSON.stringify(semanticUrl));

  return import(
    "data:text/javascript;base64," + Buffer.from(storeJs).toString("base64")
  );
}

async function loadSemanticTranslation() {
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
  return import(
    "data:text/javascript;base64," + Buffer.from(semanticJs).toString("base64")
  );
}

const store = await loadClassroomStore();
const { joinEnglishFragments } = await loadSemanticTranslation();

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
  const preAnchor = files.filter((f) => f.name < "0003_");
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
  const preAnchor = files.filter((f) => f.name < "0003_");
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
    saveQueries.length <= 9,
    `Expected <= 9 SQL statements for 50-segment 25-group saveSegments (including in-batch segments_revision read and 3 bounded FTS5 sync statements), got ${saveQueries.length}`,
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
      english: `Seed ${i}`,
      chinese: `已有 ${i}`,
      translation_group: [windowIds[i], windowIds[i + 1]],
    });
    expected.push({
      id: windowIds[i + 1],
      english: `Seed ${i + 1}`,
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
    refineQueries.length <= 8,
    `Expected <= 8 SQL statements for refineTranslations (including in-batch segments_revision read and 3 bounded FTS5 sync statements in one atomic batch), got ${refineQueries.length}`,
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
  assert.equal(afterLate[1].chinese, "");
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
          { id: s2.id, english: s2.english, chinese: "", translation_group: [] },
          { id: s3.id, english: s3.english, chinese: "初译3", translation_group: [] },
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
      { id: s1.id, english: s1.english, chinese: "合并1-2", translation_group: [s1.id, s2.id] },
      { id: s2.id, english: s2.english, chinese: "", translation_group: [] },
      { id: s3.id, english: s3.english, chinese: "初译3", translation_group: [] },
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
        [{ id: foreignSeg.id, english: foreignSeg.english, chinese: foreignSeg.chinese, translation_group: [] }],
        [{ ids: [foreignSeg.id], translation: "跨用户整理" }],
      ),
    (err) => err.status === 409,
  );
  await assert.rejects(
    () =>
      store.refineTranslations(
        owner,
        c1.id,
        [{ id: other.id, english: other.english, chinese: other.chinese, translation_group: [] }],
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
      { id: s1.id, english: s1.english, chinese: "初译1", translation_group: [] },
      { id: s2.id, english: s2.english, chinese: "初译2", translation_group: [] },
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
  const preFts = files.filter((f) => f.name < "0008_");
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
        english: "Backpropagation requires caching activations from forward pass.",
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

test("concurrent notes edit and clear stay atomic with zero stale or duplicate FTS snippets and preserved 409", async () => {
  const batches = [];
  const sqlite = await createMigratedDb(undefined, (batch) =>
    batches.push(batch),
  );
  const owner = "notes-race-owner";
  const c = await store.createClassroom(owner, "Quantum Mechanics Lecture");

  // Initial notes write executes canonical UPDATE + FTS upsert in a single atomic d1.batch
  batches.length = 0;
  const saved1 = await store.saveNotes(
    owner,
    c.id,
    "Initial quantum superposition notes.",
    0,
  );
  assert.equal(saved1.revision, 1);
  assert.equal(
    batches.length,
    1,
    "saveNotes must execute canonical UPDATE and FTS maintenance in one atomic d1.batch",
  );
  assert.equal(
    sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM classroom_search_fts WHERE owner=? AND classroom_id=? AND source_type='notes'",
      )
      .get(owner, c.id).n,
    1,
  );

  // Race 1: Request A tries to edit notes at rev=1, while Request B clears notes at rev=1 right before A's batch
  const baseAdapter = activeDb;
  let clearInterleaved = false;
  activeDb = {
    prepare: baseAdapter.prepare.bind(baseAdapter),
    async batch(stmts) {
      if (!clearInterleaved) {
        clearInterleaved = true;
        const cleared = await store.saveNotes(owner, c.id, "", 1);
        assert.equal(cleared.revision, 2);
        assert.equal(cleared.notes, "");
      }
      return baseAdapter.batch(stmts);
    },
  };

  await assert.rejects(
    store.saveNotes(owner, c.id, "Stale quantum draft that must not appear.", 1),
    (err) => err?.status === 409,
  );
  assert.equal(clearInterleaved, true);
  activeDb = baseAdapter;

  // Canonical state and FTS must both reflect the clear (zero stale or duplicate notes snippets)
  const afterClearRace = await store.classroom(owner, c.id);
  assert.equal(afterClearRace.revision, 2);
  assert.equal(afterClearRace.notes, "");
  assert.equal(
    sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM classroom_search_fts WHERE owner=? AND classroom_id=? AND source_type='notes'",
      )
      .get(owner, c.id).n,
    0,
  );
  assert.equal(
    (await store.managedClassrooms(owner, false, "superposition", 0, "notes"))
      .total,
    0,
  );
  assert.equal(
    (await store.managedClassrooms(owner, false, "Stale quantum", 0, "notes"))
      .total,
    0,
  );

  // Race 2: Request C tries to clear notes at rev=2, while Request D writes new notes at rev=2 right before C's batch
  let editInterleaved = false;
  activeDb = {
    prepare: baseAdapter.prepare.bind(baseAdapter),
    async batch(stmts) {
      if (!editInterleaved) {
        editInterleaved = true;
        const edited = await store.saveNotes(
          owner,
          c.id,
          "Final entanglement derivation notes.",
          2,
        );
        assert.equal(edited.revision, 3);
      }
      return baseAdapter.batch(stmts);
    },
  };

  await assert.rejects(
    store.saveNotes(owner, c.id, "", 2),
    (err) => err?.status === 409,
  );
  assert.equal(editInterleaved, true);
  activeDb = baseAdapter;

  // FTS must retain D's single notes row without being deleted by C's rejected 409 clear
  const afterEditRace = await store.classroom(owner, c.id);
  assert.equal(afterEditRace.revision, 3);
  assert.equal(afterEditRace.notes, "Final entanglement derivation notes.");
  assert.equal(
    sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM classroom_search_fts WHERE owner=? AND classroom_id=? AND source_type='notes'",
      )
      .get(owner, c.id).n,
    1,
  );
  const found = await store.managedClassrooms(
    owner,
    false,
    "entanglement",
    0,
    "notes",
  );
  assert.equal(found.total, 1);
  assert.equal(found.classrooms[0].match_count, 1);

  // Clearing at rev=3 keeps exact 0 FTS rows
  const clearedFinal = await store.saveNotes(owner, c.id, "", 3);
  assert.equal(clearedFinal.revision, 4);
  assert.equal(
    sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM classroom_search_fts WHERE owner=? AND classroom_id=? AND source_type='notes'",
      )
      .get(owner, c.id).n,
    0,
  );
  assert.equal(
    (await store.managedClassrooms(owner, false, "entanglement", 0, "notes"))
      .total,
    0,
  );

  sqlite.close();
});

test("failed FTS index update rolls back canonical writes and revisions atomically", async () => {
  const sqlite = await createMigratedDb();
  const baseAdapter = activeDb;
  const owner = "fts-fail-owner";

  // Helper that wraps d1.batch in the same SQLite transaction but fails on any statement touching classroom_search_fts
  function installFailingFtsAdapter() {
    activeDb = {
      prepare: baseAdapter.prepare.bind(baseAdapter),
      async batch(stmts) {
        const results = [];
        sqlite.exec("BEGIN");
        try {
          for (const s of stmts) {
            if (/\bclassroom_search_fts\b/i.test(s._sql)) {
              throw new Error("SQLITE_FULL: simulated FTS index write failure");
            }
            const isWrite =
              /\b(INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b/i.test(
                s._sql,
              );
            if (!isWrite && /^\s*(SELECT|WITH)\b/i.test(s._sql)) {
              results.push({
                results: sqlite.prepare(s._sql).all(...s._params),
              });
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

  // Seed a baseline classroom, notes, segment, and analysis while healthy
  const c = await store.createClassroom(owner, "Baseline Mechanics");
  const cNoted = await store.saveNotes(owner, c.id, "Baseline notes content.", 0);
  assert.equal(cNoted.revision, 1);
  const seg1 = crypto.randomUUID();
  await store.saveSegments(owner, c.id, [
    {
      id: seg1,
      offset_ms: 1000,
      english: "Baseline kinematics lecture.",
      chinese: "基础运动学课程。",
      translation_group: [],
    },
  ]);

  installFailingFtsAdapter();

  // 1. createClassroom failure rolls back classroom insert
  await assert.rejects(
    store.createClassroom(owner, "Should Roll Back Classroom"),
    /simulated FTS index write failure/,
  );
  assert.equal(
    sqlite
      .prepare("SELECT COUNT(*) AS n FROM classrooms WHERE owner=?")
      .get(owner).n,
    1,
  );

  // 2. saveNotes (edit) failure rolls back notes and revision
  await assert.rejects(
    store.saveNotes(owner, c.id, "Failed notes edit.", 1),
    /simulated FTS index write failure/,
  );
  // 3. saveNotes (clear) failure rolls back notes and revision
  await assert.rejects(
    store.saveNotes(owner, c.id, "", 1),
    /simulated FTS index write failure/,
  );
  // 4. renameClassroom failure rolls back title and revision
  await assert.rejects(
    store.renameClassroom(owner, c.id, "Failed Rename Title", 1),
    /simulated FTS index write failure/,
  );

  // 5. saveSegments (ungrouped) failure rolls back segment insert and segments_revision
  const segFail = crypto.randomUUID();
  await assert.rejects(
    store.saveSegments(owner, c.id, [
      {
        id: segFail,
        offset_ms: 2000,
        english: "Uncommitted segment.",
        chinese: "未提交片段。",
        translation_group: [],
      },
    ]),
    /simulated FTS index write failure/,
  );

  // 6. refineTranslations failure rolls back translation update and segments_revision
  await assert.rejects(
    store.refineTranslations(
      owner,
      c.id,
      [{ id: seg1, english: "Baseline kinematics lecture.", chinese: "基础运动学课程。", translation_group: [] }],
      [{ ids: [seg1], translation: "不应提交的新译文。" }],
    ),
    /simulated FTS index write failure/,
  );

  // 7. saveAnalysis failure rolls back analysis insert
  const anaFailId = crypto.randomUUID();
  await assert.rejects(
    store.saveAnalysis(owner, c.id, anaFailId, "Failed Summary", "Uncommitted."),
    /simulated FTS index write failure/,
  );

  // Restore adapter and verify zero canonical drift and intact FTS index
  activeDb = baseAdapter;
  const afterFailures = await store.readClassroom(owner, c.id, 0, 100);
  assert.equal(afterFailures.classroom.title, "Baseline Mechanics");
  assert.equal(afterFailures.classroom.notes, "Baseline notes content.");
  assert.equal(afterFailures.classroom.revision, 1);
  assert.equal(afterFailures.classroom.segments_revision, 1);
  assert.deepEqual(
    afterFailures.segments.map((s) => ({ id: s.id, chinese: s.chinese })),
    [{ id: seg1, chinese: "基础运动学课程。" }],
  );
  assert.equal(afterFailures.analyses.length, 0);
  assert.equal(
    (await store.managedClassrooms(owner, false, "Baseline notes", 0, "notes"))
      .total,
    1,
  );
  assert.equal(
    (await store.managedClassrooms(owner, false, "运动学", 0, "transcript"))
      .total,
    1,
  );

  sqlite.close();
});

test("duplicate segment retries produce zero duplicate FTS rows across ungrouped, delayed translation, grouped, and cross-owner retries", async () => {
  const sqlite = await createMigratedDb();
  const ownerA = "retry-owner-a";
  const ownerB = "retry-owner-b";
  const cA = await store.createClassroom(ownerA, "Retry Classroom A");
  const cB = await store.createClassroom(ownerB, "Retry Classroom B");

  // 1. Ungrouped segment saved initially with empty chinese, then retried three times with chinese
  const seg1 = crypto.randomUUID();
  await store.saveSegments(ownerA, cA.id, [
    {
      id: seg1,
      offset_ms: 1000,
      english: "Stochastic gradient descent converges reliably.",
      chinese: "",
      translation_group: [],
    },
  ]);
  assert.equal(
    sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM classroom_search_fts WHERE owner=? AND classroom_id=? AND source_id=?",
      )
      .get(ownerA, cA.id, seg1).n,
    1,
  );

  for (let attempt = 0; attempt < 3; attempt++) {
    await store.saveSegments(ownerA, cA.id, [
      {
        id: seg1,
        offset_ms: 1000,
        english: "Stochastic gradient descent converges reliably.",
        chinese: "随机梯度下降能够可靠收敛。",
        translation_group: [],
      },
    ]);
  }
  assert.equal(
    sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM classroom_search_fts WHERE owner=? AND classroom_id=? AND source_id=?",
      )
      .get(ownerA, cA.id, seg1).n,
    2,
    "Repeated ungrouped retries must keep exactly 1 english + 1 chinese FTS row",
  );

  // 2. Grouped segment retry keeps exact FTS row count (no duplicates)
  const g1 = crypto.randomUUID();
  const g2 = crypto.randomUUID();
  const groupedPayload = [
    {
      id: g1,
      offset_ms: 2000,
      english: "Eigenvalues determine stability",
      chinese: "特征值决定了系统的稳定性。",
      translation_group: [g1, g2],
    },
    {
      id: g2,
      offset_ms: 3000,
      english: "of linear dynamical systems.",
      chinese: "",
      translation_group: [],
    },
  ];
  await store.saveSegments(ownerA, cA.id, groupedPayload);
  await store.saveSegments(ownerA, cA.id, groupedPayload);
  assert.equal(
    sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM classroom_search_fts WHERE owner=? AND classroom_id=? AND source_id IN (?,?)",
      )
      .get(ownerA, cA.id, g1, g2).n,
    2,
    "Repeated grouped retries must keep exactly 1 joined english + 1 chinese FTS rows",
  );
  const groupSearch = await store.managedClassrooms(
    ownerA,
    false,
    "特征值决定",
    0,
    "transcript",
  );
  assert.equal(groupSearch.total, 1);
  assert.equal(groupSearch.classrooms[0].match_count, 1);

  // 3. Cross-owner retry using ownerA's segment id must not touch ownerA or pollute ownerB FTS
  await store.saveSegments(ownerB, cB.id, [
    {
      id: seg1,
      offset_ms: 1000,
      english: "Hijack attempt.",
      chinese: "越权重试。",
      translation_group: [],
    },
  ]);
  assert.equal(
    sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM classroom_search_fts WHERE owner=? AND classroom_id=? AND source_type IN ('english','chinese')",
      )
      .get(ownerB, cB.id).n,
    0,
  );
  assert.equal(
    (await store.managedClassrooms(ownerA, false, "随机梯度下降", 0, "transcript"))
      .classrooms[0].match_count,
    1,
  );

  sqlite.close();
});

test("live segment appends avoid unindexed FTS DELETE scans and FTS deletes use indexed key rowid lookups", async () => {
  const executed = [];
  const batches = [];
  const sqlite = await createMigratedDb(
    (sql) => executed.push(sql),
    (batch) => batches.push(batch),
  );
  const owner = "cost-owner";
  const c = await store.createClassroom(owner, "Performance Lecture");
  await store.saveNotes(owner, c.id, "Temporary performance note.", 0);

  // Seed 60 segments first so the FTS table is populated
  const seed = [];
  for (let i = 0; i < 60; i++) {
    seed.push({
      id: `perf-seg-${i}`,
      offset_ms: i * 1000,
      english: `Lecture sentence number ${i} about neural optimization.`,
      chinese: `第 ${i} 句关于神经优化的课堂内容。`,
      translation_group: [],
    });
  }
  await store.saveSegments(owner, c.id, seed);

  // 1. Live append of 2 new segments: must run in 1 batch with ZERO DELETE FROM classroom_search_fts
  executed.length = 0;
  batches.length = 0;
  await store.saveSegments(owner, c.id, [
    {
      id: "perf-live-1",
      offset_ms: 61000,
      english: "Live streaming segment one.",
      chinese: "实时流片段一。",
      translation_group: [],
    },
    {
      id: "perf-live-2",
      offset_ms: 62000,
      english: "Live streaming segment two.",
      chinese: "实时流片段二。",
      translation_group: [],
    },
  ]);
  assert.equal(batches.length, 1, "Live append must run in a single atomic batch");
  for (const sql of executed) {
    assert.ok(
      !/DELETE\s+FROM\s+classroom_search_fts/i.test(sql),
      `Live append must not DELETE from classroom_search_fts: ${sql}`,
    );
    if (/\bclassroom_search_fts(?:_keys)?\b/i.test(sql)) {
      const plan = sqlite
        .prepare("EXPLAIN QUERY PLAN " + sql)
        .all()
        .map((r) => r.detail);
      for (const line of plan) {
        assert.ok(
          !/SCAN classroom_search_fts VIRTUAL TABLE INDEX 0:$/i.test(line),
          `Unexpected unindexed FTS full scan: ${line}\nSQL: ${sql}`,
        );
      }
    }
  }

  // 2. Clearing notes & refining translations (clearing covered chinese) must DELETE via indexed key rowid lookup
  executed.length = 0;
  await store.saveNotes(owner, c.id, "", 1);
  const notesDeleteSql = executed.find((sql) =>
    /DELETE\s+FROM\s+classroom_search_fts/i.test(sql),
  );
  assert.ok(notesDeleteSql, "Expected notes clear to DELETE from classroom_search_fts");
  const notesDeletePlan = sqlite
    .prepare("EXPLAIN QUERY PLAN " + notesDeleteSql)
    .all()
    .map((r) => r.detail);
  assert.ok(
    notesDeletePlan.some((l) =>
      /USING COVERING INDEX idx_classroom_search_fts_keys_lookup/i.test(l),
    ),
    `Expected covering index lookup on classroom_search_fts_keys, got: ${notesDeletePlan.join(" | ")}`,
  );
  assert.ok(
    notesDeletePlan.every(
      (l) => !/SCAN classroom_search_fts VIRTUAL TABLE INDEX 0:$/i.test(l),
    ),
    `Unexpected unindexed FTS full scan: ${notesDeletePlan.join(" | ")}`,
  );

  executed.length = 0;
  await store.refineTranslations(
    owner,
    c.id,
    [
      {
        id: "perf-live-1",
        english: "Live streaming segment one.",
        chinese: "实时流片段一。",
        translation_group: [],
      },
      {
        id: "perf-live-2",
        english: "Live streaming segment two.",
        chinese: "实时流片段二。",
        translation_group: [],
      },
    ],
    [{ ids: ["perf-live-1", "perf-live-2"], translation: "合并后的实时流译文。" }],
  );
  const refineDeleteSql = executed.find((sql) =>
    /DELETE\s+FROM\s+classroom_search_fts/i.test(sql),
  );
  assert.ok(refineDeleteSql, "Expected refineTranslations to DELETE cleared chinese from FTS");
  const refineDeletePlan = sqlite
    .prepare("EXPLAIN QUERY PLAN " + refineDeleteSql)
    .all()
    .map((r) => r.detail);
  assert.ok(
    refineDeletePlan.some((l) =>
      /USING COVERING INDEX idx_classroom_search_fts_keys_lookup/i.test(l),
    ),
    `Expected covering index lookup on classroom_search_fts_keys, got: ${refineDeletePlan.join(" | ")}`,
  );
  assert.ok(
    refineDeletePlan.every(
      (l) => !/SCAN classroom_search_fts VIRTUAL TABLE INDEX 0:$/i.test(l),
    ),
    `Unexpected unindexed FTS full scan: ${refineDeletePlan.join(" | ")}`,
  );
  // Cleared chinese for perf-live-2 must no longer match in FTS
  assert.equal(
    (await store.managedClassrooms(owner, false, "实时流片段二", 0, "transcript"))
      .total,
    0,
  );
  assert.equal(
    (await store.managedClassrooms(owner, false, "合并后的实时流译文", 0, "transcript"))
      .total,
    1,
  );

  sqlite.close();
});

test("pre-0008 migration fallback preserves canonical writes and 409 conflict handling across all mutations", async () => {
  const files = await migrationFiles();
  const pre0008 = files.filter((f) => f.name < "0008_");
  const sqlite = new DatabaseSync(":memory:");
  for (const file of pre0008) await execMigration(sqlite, file.fullPath);
  activeDb = createD1Adapter(sqlite);

  const owner = "pre0008-owner";
  const c = await store.createClassroom(owner, "Legacy Pre-0008 Class");

  // renameClassroom succeeds and enforces 409
  const renamed = await store.renameClassroom(owner, c.id, "Renamed Pre-0008 Class", 0);
  assert.equal(renamed.revision, 1);
  await assert.rejects(
    store.renameClassroom(owner, c.id, "Stale Rename", 0),
    (err) => err?.status === 409,
  );

  // saveNotes succeeds, clears, and enforces 409
  const noted = await store.saveNotes(owner, c.id, "Legacy notes body.", 1);
  assert.equal(noted.revision, 2);
  await assert.rejects(
    store.saveNotes(owner, c.id, "Stale notes", 1),
    (err) => err?.status === 409,
  );
  const cleared = await store.saveNotes(owner, c.id, "", 2);
  assert.equal(cleared.revision, 3);
  assert.equal(cleared.notes, "");

  // saveSegments + refineTranslations + 409
  const s1 = crypto.randomUUID();
  await store.saveSegments(owner, c.id, [
    {
      id: s1,
      offset_ms: 0,
      english: "Legacy transcript sentence.",
      chinese: "旧版译文。",
      translation_group: [],
    },
  ]);
  await store.refineTranslations(
    owner,
    c.id,
    [{ id: s1, english: "Legacy transcript sentence.", chinese: "旧版译文。", translation_group: [] }],
    [{ ids: [s1], translation: "旧版精修译文。" }],
  );
  await assert.rejects(
    store.refineTranslations(
      owner,
      c.id,
      [{ id: s1, english: "Legacy transcript sentence.", chinese: "旧版译文。", translation_group: [] }],
      [{ ids: [s1], translation: "冲突译文。" }],
    ),
    (err) => err?.status === 409,
  );

  // saveAnalysis + idempotent retry + 409
  const reqId = crypto.randomUUID();
  const a1 = await store.saveAnalysis(owner, c.id, reqId, "Summary", "Legacy summary.");
  const a1Retry = await store.saveAnalysis(owner, c.id, reqId, "Summary", "Legacy summary.");
  assert.equal(a1Retry.id, a1.id);
  await assert.rejects(
    store.saveAnalysis(owner, c.id, reqId, "Summary", "Different summary."),
    (err) => err?.status === 409,
  );

  // managedClassrooms falls back to LIKE cleanly on pre-0008 DB
  const search = await store.managedClassrooms(owner, false, "Legacy summary", 0, "summary");
  assert.equal(search.total, 1);
  assert.equal(search.classrooms[0].id, c.id);

  sqlite.close();
});

test("whitespace-only ungrouped segment drafts normalize to empty-string no-op and keep short and trigram searches consistent", async () => {
  const sqlite = await createMigratedDb();
  const owner = "whitespace-seg-owner";
  const c = await store.createClassroom(owner, "Whitespace Draft Classroom");

  // 1. Save an ungrouped segment with an initial translation
  const seg1 = crypto.randomUUID();
  await store.saveSegments(owner, c.id, [
    {
      id: seg1,
      offset_ms: 1000,
      english: "Gradient descent step size controls convergence.",
      chinese: "本段过期翻译",
      translation_group: [],
    },
  ]);

  // 2. Retry the same ID with whitespace-only chinese (accepted by API route)
  await store.saveSegments(owner, c.id, [
    {
      id: seg1,
      offset_ms: 1000,
      english: "Gradient descent step size controls convergence.",
      chinese: "   ",
      translation_group: [],
    },
  ]);
  await store.saveSegments(owner, c.id, [
    {
      id: seg1,
      offset_ms: 1000,
      english: "Gradient descent step size controls convergence.",
      chinese: "\t \n ",
      translation_group: [],
    },
  ]);

  // Canonical row must preserve "本段过期翻译" (empty-string no-op)
  const afterWhitespace = await store.readClassroom(owner, c.id, 0, 100);
  assert.equal(afterWhitespace.segments[0].chinese, "本段过期翻译");

  // Exact single chinese FTS row matches canonical value
  const ftsRows = sqlite
    .prepare(
      "SELECT content FROM classroom_search_fts WHERE owner=? AND classroom_id=? AND source_id=? AND source_type='chinese'",
    )
    .all(owner, c.id, seg1);
  assert.deepEqual(
    ftsRows.map((r) => r.content),
    ["本段过期翻译"],
  );

  // Both short (<3 chars LIKE) and trigram (>=3 chars FTS5) searches agree
  const shortAfterWs = await store.managedClassrooms(
    owner,
    false,
    "过期",
    0,
    "transcript",
  );
  assert.equal(shortAfterWs.total, 1);
  assert.equal(shortAfterWs.classrooms[0].match_count, 1);
  assert.equal(shortAfterWs.classrooms[0].matches[0].source, "chinese");
  assert.ok(shortAfterWs.classrooms[0].matches[0].text.includes("本段过期翻译"));

  const trigramAfterWs = await store.managedClassrooms(
    owner,
    false,
    "过期翻译",
    0,
    "transcript",
  );
  assert.equal(trigramAfterWs.total, 1);
  assert.equal(trigramAfterWs.classrooms[0].match_count, 1);
  assert.equal(trigramAfterWs.classrooms[0].matches[0].source, "chinese");
  assert.ok(trigramAfterWs.classrooms[0].matches[0].text.includes("本段过期翻译"));

  // 3. Mixed grouped batch containing an ungrouped retry with whitespace-only chinese also preserves seg1
  const g1 = crypto.randomUUID();
  await store.saveSegments(owner, c.id, [
    {
      id: seg1,
      offset_ms: 1000,
      english: "Gradient descent step size controls convergence.",
      chinese: "   ",
      translation_group: [],
    },
    {
      id: g1,
      offset_ms: 2000,
      english: "Momentum accelerates convergence.",
      chinese: "动量法加快收敛。",
      translation_group: [g1],
    },
  ]);
  const afterMixed = await store.readClassroom(owner, c.id, 0, 100);
  assert.equal(
    afterMixed.segments.find((s) => s.id === seg1)?.chinese,
    "本段过期翻译",
  );
  assert.equal(
    (await store.managedClassrooms(owner, false, "过期", 0, "transcript")).total,
    1,
  );
  assert.equal(
    (await store.managedClassrooms(owner, false, "过期翻译", 0, "transcript"))
      .total,
    1,
  );

  // 4. Brand-new ungrouped segment with whitespace-only chinese stores "" and creates no chinese FTS row
  const segBlank = crypto.randomUUID();
  await store.saveSegments(owner, c.id, [
    {
      id: segBlank,
      offset_ms: 3000,
      english: "Learning rate schedules decay over epochs.",
      chinese: "   ",
      translation_group: [],
    },
  ]);
  const afterBlank = await store.readClassroom(owner, c.id, 0, 100);
  assert.equal(
    afterBlank.segments.find((s) => s.id === segBlank)?.chinese,
    "",
  );
  assert.equal(
    sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM classroom_search_fts WHERE owner=? AND classroom_id=? AND source_id=? AND source_type='chinese'",
      )
      .get(owner, c.id, segBlank).n,
    0,
  );

  // 5. Overwriting seg1 with a new non-empty translation replaces both canonical and FTS consistently
  await store.saveSegments(owner, c.id, [
    {
      id: seg1,
      offset_ms: 1000,
      english: "Gradient descent step size controls convergence.",
      chinese: "本段全新翻译",
      translation_group: [],
    },
  ]);
  assert.equal(
    (await store.managedClassrooms(owner, false, "过期", 0, "transcript")).total,
    0,
  );
  assert.equal(
    (await store.managedClassrooms(owner, false, "过期翻译", 0, "transcript"))
      .total,
    0,
  );
  assert.equal(
    (await store.managedClassrooms(owner, false, "全新", 0, "transcript")).total,
    1,
  );
  assert.equal(
    (await store.managedClassrooms(owner, false, "全新翻译", 0, "transcript"))
      .total,
    1,
  );

  sqlite.close();
});

test("grouped saveSegments clears absorbed member chinese in segments and FTS5, allows subsequent refineTranslations without 409, and indexes joined English for FTS5 and LIKE search", async () => {
  const sqlite = await createMigratedDb();
  const owner = "grouped-fts-owner";
  const c = await store.createClassroom(owner, "Pharmacology Lecture");

  const s1 = crypto.randomUUID();
  const s2 = crypto.randomUUID();

  // 1. Save two ungrouped draft segments first
  await store.saveSegments(owner, c.id, [
    {
      id: s1,
      offset_ms: 1000,
      english: "Do not exceed",
      chinese: "旧草稿一",
      translation_group: [],
    },
    {
      id: s2,
      offset_ms: 2000,
      english: "0.25 mg per dose.",
      chinese: "过期成员草稿",
      translation_group: [],
    },
  ]);

  // 2. Group [s1, s2] via saveSegments
  await store.saveSegments(owner, c.id, [
    {
      id: s1,
      offset_ms: 1000,
      english: "Do not exceed",
      chinese: "每次剂量请勿超过0.25毫克。",
      translation_group: [s1, s2],
    },
  ]);

  // Absorbed member s2 must have chinese cleared in segments and removed from FTS5
  const rows = sqlite
    .prepare(
      "SELECT id, chinese, translation_group, translation_anchor_id FROM segments WHERE classroom_id=? ORDER BY seq",
    )
    .all(c.id);
  assert.equal(rows[0].chinese, "每次剂量请勿超过0.25毫克。");
  assert.equal(rows[1].chinese, "");
  assert.equal(rows[1].translation_anchor_id, s1);

  assert.equal(
    (await store.managedClassrooms(owner, false, "过期成员草稿", 0, "transcript"))
      .total,
    0,
    "Stale absorbed member chinese must be deleted from FTS5",
  );
  assert.equal(
    (await store.managedClassrooms(owner, false, "过期", 0, "transcript")).total,
    0,
    "Stale absorbed member chinese must not match LIKE search",
  );

  // Joined English must be indexed on anchor s1 and removed from absorbed member s2
  const englishFtsRows = sqlite
    .prepare(
      "SELECT source_id, content FROM classroom_search_fts WHERE owner=? AND classroom_id=? AND source_type='english'",
    )
    .all(owner, c.id);
  assert.deepEqual(
    englishFtsRows.map((r) => ({ source_id: r.source_id, content: r.content })),
    [{ source_id: s1, content: "Do not exceed 0.25 mg per dose." }],
  );

  // Cross-fragment English phrase matches under FTS5 (>= 3 chars)
  const ftsCross = await store.managedClassrooms(
    owner,
    false,
    "exceed 0.25",
    0,
    "transcript",
  );
  assert.equal(ftsCross.total, 1);
  assert.equal(ftsCross.classrooms[0].id, c.id);
  assert.equal(ftsCross.classrooms[0].match_count, 1);
  assert.equal(ftsCross.classrooms[0].matches[0].source, "english");
  assert.equal(ftsCross.classrooms[0].matches[0].offset_ms, 1000);
  assert.ok(ftsCross.classrooms[0].matches[0].text.includes("exceed 0.25"));

  // Short query (< 3 chars) uses LIKE over grouped English and returns anchor offset + joined text
  const likeCrossShort = await store.managedClassrooms(
    owner,
    false,
    "0.",
    0,
    "transcript",
  );
  assert.equal(likeCrossShort.total, 1);
  assert.equal(likeCrossShort.classrooms[0].id, c.id);
  assert.equal(likeCrossShort.classrooms[0].matches[0].source, "english");
  assert.equal(likeCrossShort.classrooms[0].matches[0].offset_ms, 1000);
  assert.ok(
    likeCrossShort.classrooms[0].matches[0].text.includes("exceed 0.25"),
  );

  // 3. Subsequent refineTranslations succeeds without HTTP 409 when client expects cleared s2.chinese=""
  await store.refineTranslations(
    owner,
    c.id,
    [
      {
        id: s1,
        english: "Do not exceed",
        chinese: "每次剂量请勿超过0.25毫克。",
        translation_group: [s1, s2],
      },
      {
        id: s2,
        english: "0.25 mg per dose.",
        chinese: "",
        translation_group: [],
      },
    ],
    [
      { ids: [s1], translation: "切勿超过" },
      { ids: [s2], translation: "单次0.25毫克。" },
    ],
  );

  // After splitting [s1, s2] into [s1] + [s2], individual english FTS rows are restored
  const splitEnglishFtsRows = sqlite
    .prepare(
      "SELECT source_id, content FROM classroom_search_fts WHERE owner=? AND classroom_id=? AND source_type='english' ORDER BY offset_ms",
    )
    .all(owner, c.id);
  assert.deepEqual(
    splitEnglishFtsRows.map((r) => ({
      source_id: r.source_id,
      content: r.content,
    })),
    [
      { source_id: s1, content: "Do not exceed" },
      { source_id: s2, content: "0.25 mg per dose." },
    ],
  );
  assert.equal(
    (await store.managedClassrooms(owner, false, "exceed 0.25", 0, "transcript"))
      .total,
    0,
  );

  // Re-merging via refineTranslations restores joined English in FTS5
  await store.refineTranslations(
    owner,
    c.id,
    [
      { id: s1, english: "Do not exceed", chinese: "切勿超过", translation_group: [s1] },
      { id: s2, english: "0.25 mg per dose.", chinese: "单次0.25毫克。", translation_group: [s2] },
    ],
    [{ ids: [s1, s2], translation: "单次剂量不得超过0.25毫克。" }],
  );
  assert.equal(
    (await store.managedClassrooms(owner, false, "exceed 0.25", 0, "transcript"))
      .total,
    1,
  );

  // Pre-0008 missing-FTS fallback (LIKE) also matches cross-fragment English phrase
  sqlite.exec("DROP TABLE classroom_search_fts");
  const likeFallback = await store.managedClassrooms(
    owner,
    false,
    "exceed 0.25",
    0,
    "transcript",
  );
  assert.equal(likeFallback.total, 1);
  assert.equal(likeFallback.classrooms[0].id, c.id);
  assert.equal(likeFallback.classrooms[0].matches[0].source, "english");
  assert.ok(likeFallback.classrooms[0].matches[0].text.includes("exceed 0.25"));

  sqlite.close();
});

test("Drizzle migration 0009 rebuilds grouped segment FTS5 entries and excludes absorbed members across FTS5 and LIKE search", async () => {
  const files = await migrationFiles();
  const upTo0007 = files.filter((f) => f.name < "0008_");
  const migration0008 = files.find((f) => f.name.startsWith("0008_"));
  const migration0009 = files.find((f) => f.name.startsWith("0009_"));
  assert.ok(migration0008, "Expected 0008 migration file");
  assert.ok(migration0009, "Expected 0009 migration file");

  const sqlite = new DatabaseSync(":memory:");
  for (const file of upTo0007) await execMigration(sqlite, file.fullPath);

  const owner = "migration-0009-owner";
  const classroomId = "cls-pre-0008-grouped";
  const analysisId = "ana-pre-0008";
  const now = "2026-06-15T12:00:00.000Z";

  sqlite
    .prepare(
      "INSERT INTO classrooms(id,owner,title,created_at,notes) VALUES (?,?,?,?,?)",
    )
    .run(
      classroomId,
      owner,
      "Pharmacology Safety Review",
      now,
      "Dosage thresholds and clinical notes.",
    );
  sqlite
    .prepare(
      "INSERT INTO analyses(id,classroom_id,owner,title,content,created_at) VALUES (?,?,?,?,?,?)",
    )
    .run(
      analysisId,
      classroomId,
      owner,
      "Executive Summary",
      "Strict dosing guidelines apply.",
      now,
    );

  const insertSeg = sqlite.prepare(
    "INSERT INTO segments(id,classroom_id,owner,offset_ms,english,chinese,translation_group,translation_anchor_id) VALUES (?,?,?,?,?,?,?,?)",
  );
  // Group 1: s1 (anchor) + s2 (absorbed) + s2-empty (empty absorbed)
  insertSeg.run(
    "s1",
    classroomId,
    owner,
    1000,
    "Do not ",
    "切勿超过规定剂量。",
    JSON.stringify(["s1", "s2", "s2-empty"]),
    "s1",
  );
  insertSeg.run(
    "s2",
    classroomId,
    owner,
    4000,
    "exceed 0.25 mg per dose.",
    "",
    "[]",
    "s1",
  );
  insertSeg.run(
    "s2-empty",
    classroomId,
    owner,
    5000,
    "",
    "",
    "[]",
    "s1",
  );
  // Group 2: s3 (anchor) + s4 (absorbed with stale Chinese draft)
  insertSeg.run(
    "s3",
    classroomId,
    owner,
    7000,
    "Run every check",
    "每次都必须执行全部检查。",
    JSON.stringify(["s3", "s4"]),
    "s3",
  );
  insertSeg.run(
    "s4",
    classroomId,
    owner,
    9000,
    "before release.",
    "跳过测试（旧草稿）",
    "[]",
    "s3",
  );
  // Ungrouped segment
  insertSeg.run(
    "s5",
    classroomId,
    owner,
    12000,
    "Standalone verification step.",
    "独立验证步骤。",
    "[]",
    null,
  );
  // Orphan absorbed row pointing to a nonexistent anchor
  insertSeg.run(
    "s-orphan",
    classroomId,
    owner,
    15000,
    "Orphan fragment text.",
    "孤立旧草稿",
    "[]",
    "missing-anchor-id",
  );

  // Apply 0008 and verify pre-0009 stale behavior before running 0009
  await execMigration(sqlite, migration0008.fullPath);
  activeDb = createD1Adapter(sqlite);

  assert.equal(
    (
      await store.managedClassrooms(
        owner,
        false,
        "Do not exceed",
        0,
        "transcript",
      )
    ).total,
    0,
    "Pre-0009 stale 0008 backfill misses cross-fragment English phrase",
  );
  const pre0009AbsorbedEn = await store.managedClassrooms(
    owner,
    false,
    "0.25 mg",
    0,
    "transcript",
  );
  assert.equal(pre0009AbsorbedEn.total, 1);
  assert.equal(
    pre0009AbsorbedEn.classrooms[0].matches[0].offset_ms,
    4000,
    "Pre-0009 stale 0008 backfill indexes absorbed English at absorbed offset",
  );
  assert.equal(
    (
      await store.managedClassrooms(
        owner,
        false,
        "跳过测试（旧草稿）",
        0,
        "transcript",
      )
    ).total,
    1,
    "Pre-0009 stale 0008 backfill surfaces stale absorbed Chinese draft",
  );

  const nonSegmentKeysBefore = sqlite
    .prepare(
      "SELECT doc_id, source_type, source_id FROM classroom_search_fts_keys WHERE source_type IN ('title','notes','summary') ORDER BY doc_id",
    )
    .all();

  await execMigration(sqlite, migration0009.fullPath);
  // Re-running 0009 must be idempotent
  await execMigration(sqlite, migration0009.fullPath);

  // Non-segment FTS keys and rows remain intact with unchanged doc_ids
  const nonSegmentKeysAfter = sqlite
    .prepare(
      "SELECT doc_id, source_type, source_id FROM classroom_search_fts_keys WHERE source_type IN ('title','notes','summary') ORDER BY doc_id",
    )
    .all();
  assert.deepEqual(nonSegmentKeysAfter, nonSegmentKeysBefore);

  // Verify exact English FTS5 entries (merged via joinEnglishFragments rules on anchors, ungrouped preserved, no absorbed or orphan rows)
  const englishFtsRows = sqlite
    .prepare(
      "SELECT source_id, offset_ms, content FROM classroom_search_fts WHERE owner=? AND classroom_id=? AND source_type='english' ORDER BY offset_ms",
    )
    .all(owner, classroomId)
    .map((r) => ({
      source_id: r.source_id,
      offset_ms: r.offset_ms,
      content: r.content,
    }));
  assert.deepEqual(englishFtsRows, [
    {
      source_id: "s1",
      offset_ms: 1000,
      content: joinEnglishFragments([
        "Do not ",
        "exceed 0.25 mg per dose.",
        "",
      ]),
    },
    {
      source_id: "s3",
      offset_ms: 7000,
      content: joinEnglishFragments(["Run every check", "before release."]),
    },
    {
      source_id: "s5",
      offset_ms: 12000,
      content: "Standalone verification step.",
    },
  ]);

  // Verify exact Chinese FTS5 entries (anchors + ungrouped only; stale absorbed draft s4 and orphan excluded)
  const chineseFtsRows = sqlite
    .prepare(
      "SELECT source_id, offset_ms, content FROM classroom_search_fts WHERE owner=? AND classroom_id=? AND source_type='chinese' ORDER BY offset_ms",
    )
    .all(owner, classroomId)
    .map((r) => ({
      source_id: r.source_id,
      offset_ms: r.offset_ms,
      content: r.content,
    }));
  assert.deepEqual(chineseFtsRows, [
    { source_id: "s1", offset_ms: 1000, content: "切勿超过规定剂量。" },
    { source_id: "s3", offset_ms: 7000, content: "每次都必须执行全部检查。" },
    { source_id: "s5", offset_ms: 12000, content: "独立验证步骤。" },
  ]);

  // Verify no dangling keys for absorbed or orphan rows
  const allSegmentKeys = sqlite
    .prepare(
      "SELECT source_type, source_id FROM classroom_search_fts_keys WHERE owner=? AND classroom_id=? AND source_type IN ('english','chinese') ORDER BY source_type, source_id",
    )
    .all(owner, classroomId)
    .map((r) => `${r.source_type}:${r.source_id}`);
  assert.deepEqual(allSegmentKeys, [
    "chinese:s1",
    "chinese:s3",
    "chinese:s5",
    "english:s1",
    "english:s3",
    "english:s5",
  ]);

  activeDb = createD1Adapter(sqlite);

  // Cross-fragment FTS5 search hits anchor s1 at offset_ms 1000
  const crossHit = await store.managedClassrooms(
    owner,
    false,
    "Do not exceed",
    0,
    "transcript",
  );
  assert.equal(crossHit.total, 1);
  assert.equal(crossHit.classrooms[0].id, classroomId);
  assert.equal(crossHit.classrooms[0].match_count, 1);
  assert.equal(crossHit.classrooms[0].matches[0].source, "english");
  assert.equal(crossHit.classrooms[0].matches[0].offset_ms, 1000);

  // Absorbed-member English text matches only via anchor s1 (offset_ms 1000), never at s2's 4000ms
  const absorbedEnHit = await store.managedClassrooms(
    owner,
    false,
    "0.25 mg",
    0,
    "transcript",
  );
  assert.equal(absorbedEnHit.total, 1);
  assert.equal(absorbedEnHit.classrooms[0].match_count, 1);
  assert.equal(absorbedEnHit.classrooms[0].matches[0].offset_ms, 1000);

  // Stale absorbed Chinese draft returns 0 hits in both FTS5 (>= 3 chars) and LIKE (< 3 chars)
  assert.equal(
    (
      await store.managedClassrooms(
        owner,
        false,
        "跳过测试（旧草稿）",
        0,
        "transcript",
      )
    ).total,
    0,
    "Stale absorbed Chinese draft must not match FTS5 search",
  );
  assert.equal(
    (await store.managedClassrooms(owner, false, "跳过", 0, "transcript")).total,
    0,
    "Stale absorbed Chinese draft must not match short-query LIKE search",
  );
  assert.equal(
    (await store.managedClassrooms(owner, false, "孤立", 0, "transcript")).total,
    0,
    "Orphan absorbed Chinese draft must not match short-query LIKE search",
  );

  // Non-segment FTS5 searches (title, notes, summary) still succeed
  assert.equal(
    (await store.managedClassrooms(owner, false, "Pharmacology", 0, "all")).total,
    1,
  );
  assert.equal(
    (await store.managedClassrooms(owner, false, "Dosage thresholds", 0, "notes"))
      .total,
    1,
  );
  assert.equal(
    (await store.managedClassrooms(owner, false, "Strict dosing", 0, "summary"))
      .total,
    1,
  );

  sqlite.close();
});

test("Drizzle migration 0009 preserves post-0008 saveSegments entries and matches joinEnglishFragments across decimals, punctuation, contractions, hyphens, and quotes", async () => {
  const files = await migrationFiles();
  const upTo0008 = files.filter((f) => f.name < "0009_");
  const migration0009 = files.find((f) => f.name.startsWith("0009_"));
  assert.ok(migration0009, "Expected 0009 migration file");

  const sqlite = new DatabaseSync(":memory:");
  for (const file of upTo0008) await execMigration(sqlite, file.fullPath);
  activeDb = createD1Adapter(sqlite);

  const owner = "migration-0009-parity-owner";
  const created = await store.createClassroom(owner, "Join Parity Classroom");
  const classroomId = created.id;

  const cases = [
    {
      name: "split-decimal",
      parts: ["Dose 0", ".25 mg"],
      chinese: "剂量 0.25 毫克。",
      query: "0.25",
    },
    {
      name: "multi-decimal-version",
      parts: ["Release v1", ".2", ".3"],
      chinese: "版本 v1.2.3。",
      query: "v1.2.3",
    },
    {
      name: "leading-decimal-after-word",
      parts: ["Use", ".25 mg."],
      chinese: "使用 .25 毫克。",
      query: "Use .25",
    },
    {
      name: "hyphen-and-punctuation",
      parts: ["This is non-", "convex optimization", ", without", "constraints."],
      chinese: "这是无约束非凸优化。",
      query: "non-convex",
    },
    {
      name: "brackets-possessive-contraction",
      parts: ["See (", "eq.", "1", ")", ";", "Newton", "'s law", "do", "n't fail", "!"],
      chinese: "见式1；牛顿定律不会失效！",
      query: "don't fail",
    },
    {
      name: "contractions-ascii-and-curly",
      parts: ["we", "'re", "sure", "it", "'ll", "work", "and", "don", "’t", "stop"],
      chinese: "我们确定它会起作用且不要停。",
      query: "we're sure",
    },
    {
      name: "contractions-more-and-word-boundary",
      parts: ["I", "'ve", "heard", "they", "'d", "say", "I", "'m", "foo", "'so", "bar", "'read", "baz", "n'ts"],
      chinese: "边界收缩测试。",
      query: "foo 'so",
    },
    {
      name: "curly-nt-contraction",
      parts: ["do", "n’t", "skip", "steps"],
      chinese: "不要跳过步骤。",
      query: "don’t skip",
    },
    {
      name: "post-apostrophe-split-contractions-ascii",
      parts: ["don'", "t stop", "and", "we'", "re ready", "while", "I'", "ve seen", "it'", "ll work"],
      chinese: "不要停，我们准备好了。",
      query: "don't stop",
      expected: "don't stop and we're ready while I've seen it'll work",
    },
    {
      name: "post-apostrophe-split-contractions-curly-and-suffixes",
      parts: ["Don’", "t exceed", "Newton'", "s law", "they'", "d agree", "I'", "m here"],
      chinese: "不要违反牛顿定律。",
      query: "Don’t exceed",
      expected: "Don’t exceed Newton's law they'd agree I'm here",
    },
    {
      name: "post-apostrophe-closing-quotes-and-word-boundaries",
      parts: ["He said 'hi'", "then left.", "He said 'ok'", "so we continued.", "don'", "ts", "'", "t"],
      chinese: "闭合单引号与词边界测试。",
      query: "then left",
      expected: "He said 'hi' then left. He said 'ok' so we continued. don' ts ' t",
    },
    {
      name: "leading-hyphens-signed-numbers-percent",
      parts: ["real", "-time", "3", "-D", "left", "- right", "temp", "-5", "delta", "-0", ".5", "50", "%"],
      chinese: "实时三维参数。",
      query: "real-time 3-D",
    },
    {
      name: "double-quote-parity",
      parts: ['He said "', "array[", "0", "]", ":", "ready", "?"],
      chinese: "他说数组就绪了吗？",
      query: '"array[0]:',
    },
    {
      name: "quoted-decimal-and-paired-quotes",
      parts: ['"', ".25", '"', "and", 'Compare "a"', "and", '"b"', "here."],
      chinese: "比较引号。",
      query: '".25" and',
    },
    {
      name: "curly-quotes",
      parts: ["“", "quoted", "”", "and", "‘", "single", "’"],
      chinese: "中文弯引号测试。",
      query: "“quoted”",
    },
    {
      name: "empty-fragment",
      parts: ["real", "", "-time", ""],
      chinese: "空片段实时测试。",
      query: "real-time",
    },
  ];

  const segmentsToSave = [];
  const expectedByAnchor = new Map();
  let offsetMs = 1000;
  for (const testCase of cases) {
    const ids = testCase.parts.map(() => crypto.randomUUID());
    const anchorOffset = offsetMs;
    const expected = joinEnglishFragments(testCase.parts);
    if (testCase.expected !== undefined) {
      assert.equal(expected, testCase.expected, `Unexpected joinEnglishFragments output for ${testCase.name}`);
    }
    expectedByAnchor.set(ids[0], {
      name: testCase.name,
      offset_ms: anchorOffset,
      content: expected,
      query: testCase.query,
    });
    testCase.parts.forEach((part, idx) => {
      segmentsToSave.push({
        id: ids[idx],
        offset_ms: offsetMs,
        english: part,
        chinese: idx === 0 ? testCase.chinese : "",
        translation_group: idx === 0 ? ids : [],
      });
      offsetMs += 1000;
    });
  }

  await store.saveSegments(owner, classroomId, segmentsToSave);

  const readEnglishFts = () =>
    sqlite
      .prepare(
        "SELECT source_id, offset_ms, content FROM classroom_search_fts WHERE owner=? AND classroom_id=? AND source_type='english' ORDER BY offset_ms",
      )
      .all(owner, classroomId)
      .map((r) => ({
        source_id: r.source_id,
        offset_ms: r.offset_ms,
        content: r.content,
      }));

  // Pre-0009 assertions: saveSegments on 0008 already produces exact joinEnglishFragments content
  const beforeRows = readEnglishFts();
  assert.equal(beforeRows.length, cases.length);
  for (const row of beforeRows) {
    const exp = expectedByAnchor.get(row.source_id);
    assert.ok(exp, `Unexpected anchor ${row.source_id}`);
    assert.equal(row.offset_ms, exp.offset_ms);
    assert.equal(row.content, exp.content, `Pre-0009 mismatch for ${exp.name}`);
  }
  const preDecimalSearch = await store.managedClassrooms(
    owner,
    false,
    "0.25",
    0,
    "transcript",
  );
  assert.equal(preDecimalSearch.total, 1);
  assert.ok(
    preDecimalSearch.classrooms[0].matches.some(
      (m) => m.offset_ms === 1000 && m.source === "english",
    ),
    'Pre-0009 search for "0.25" must find "Dose 0.25 mg"',
  );

  // Run migration 0009 (and verify idempotency)
  await execMigration(sqlite, migration0009.fullPath);
  await execMigration(sqlite, migration0009.fullPath);

  // Post-0009 assertions: every entry must remain byte-for-byte identical to saveSegments / joinEnglishFragments
  const afterRows = readEnglishFts();
  assert.deepEqual(
    afterRows,
    beforeRows,
    "Migration 0009 must not corrupt already-correct grouped English FTS entries",
  );

  for (const [, exp] of expectedByAnchor) {
    const res = await store.managedClassrooms(
      owner,
      false,
      exp.query,
      0,
      "transcript",
    );
    assert.equal(
      res.total,
      1,
      `Post-0009 search for ${JSON.stringify(exp.query)} (${exp.name}) must match`,
    );
    assert.ok(
      res.classrooms[0].matches.some(
        (m) => m.source === "english" && m.offset_ms === exp.offset_ms,
      ),
      `Post-0009 search for ${JSON.stringify(exp.query)} (${exp.name}) must hit anchor offset ${exp.offset_ms}`,
    );
  }

  sqlite.close();
});

test("concurrent conflicting refineTranslations and grouped saveSegments do not clobber committed English FTS5 entry", async () => {
  const sqlite = await createMigratedDb();
  const owner = "concurrent-fts-guard-owner";

  // 1. Concurrent refineTranslations: [Alpha, Beta, Gamma] wins, [Alpha, Beta] loses with 409
  const c1 = await store.createClassroom(owner, "Concurrent Refine FTS Guard");
  const r1 = crypto.randomUUID();
  const r2 = crypto.randomUUID();
  const r3 = crypto.randomUUID();
  await store.saveSegments(owner, c1.id, [
    { id: r1, offset_ms: 1000, english: "Alpha", chinese: "甲", translation_group: [] },
    { id: r2, offset_ms: 2000, english: "Beta", chinese: "乙", translation_group: [] },
    { id: r3, offset_ms: 3000, english: "Gamma", chinese: "丙", translation_group: [] },
  ]);

  const [refineThree, refineTwo] = await Promise.allSettled([
    store.refineTranslations(
      owner,
      c1.id,
      [
        { id: r1, english: "Alpha", chinese: "甲", translation_group: [] },
        { id: r2, english: "Beta", chinese: "乙", translation_group: [] },
        { id: r3, english: "Gamma", chinese: "丙", translation_group: [] },
      ],
      [{ ids: [r1, r2, r3], translation: "甲乙丙" }],
    ),
    store.refineTranslations(
      owner,
      c1.id,
      [
        { id: r1, english: "Alpha", chinese: "甲", translation_group: [] },
        { id: r2, english: "Beta", chinese: "乙", translation_group: [] },
      ],
      [{ ids: [r1, r2], translation: "甲乙" }],
    ),
  ]);

  assert.equal(refineThree.status, "fulfilled");
  assert.deepEqual(refineThree.value, { saved: 3, segments_revision: 2 });
  assert.equal(refineTwo.status, "rejected");
  assert.equal(refineTwo.reason?.status, 409);

  // Base table keeps the 3-row group and FTS5 must retain "Alpha Beta Gamma"
  const refineFtsRows = sqlite
    .prepare(
      "SELECT source_id, content FROM classroom_search_fts WHERE owner=? AND classroom_id=? AND source_type='english'",
    )
    .all(owner, c1.id);
  assert.deepEqual(
    refineFtsRows.map((r) => ({ source_id: r.source_id, content: r.content })),
    [{ source_id: r1, content: "Alpha Beta Gamma" }],
  );
  assert.equal(
    (await store.managedClassrooms(owner, false, "Gamma", 0, "transcript")).total,
    1,
    "Gamma must remain searchable in FTS5 after losing concurrent refineTranslations",
  );

  // 2. Concurrent grouped saveSegments: [Alpha, Beta, Gamma] wins, [Alpha, Beta] loses with 409
  const c2 = await store.createClassroom(owner, "Concurrent Grouped Save FTS Guard");
  const s1 = crypto.randomUUID();
  const s2 = crypto.randomUUID();
  const s3 = crypto.randomUUID();
  await store.saveSegments(owner, c2.id, [
    { id: s1, offset_ms: 1000, english: "Alpha", chinese: "", translation_group: [] },
    { id: s2, offset_ms: 2000, english: "Beta", chinese: "", translation_group: [] },
    { id: s3, offset_ms: 3000, english: "Delta", chinese: "", translation_group: [] },
  ]);

  const [saveThree, saveTwo] = await Promise.allSettled([
    store.saveSegments(owner, c2.id, [
      {
        id: s1,
        offset_ms: 1000,
        english: "Alpha",
        chinese: "甲乙丁",
        translation_group: [s1, s2, s3],
      },
    ]),
    store.saveSegments(owner, c2.id, [
      {
        id: s1,
        offset_ms: 1000,
        english: "Alpha",
        chinese: "甲乙",
        translation_group: [s1, s2],
      },
    ]),
  ]);

  assert.equal(saveThree.status, "fulfilled");
  assert.deepEqual(saveThree.value, { saved: 1, segments_revision: 2 });
  assert.equal(saveTwo.status, "rejected");
  assert.equal(saveTwo.reason?.status, 409);

  const saveFtsRows = sqlite
    .prepare(
      "SELECT source_id, content FROM classroom_search_fts WHERE owner=? AND classroom_id=? AND source_type='english'",
    )
    .all(owner, c2.id);
  assert.deepEqual(
    saveFtsRows.map((r) => ({ source_id: r.source_id, content: r.content })),
    [{ source_id: s1, content: "Alpha Beta Delta" }],
  );
  assert.equal(
    (await store.managedClassrooms(owner, false, "Delta", 0, "transcript")).total,
    1,
    "Delta must remain searchable in FTS5 after losing concurrent grouped saveSegments",
  );

  sqlite.close();
});

test("LIKE and FTS5 search join grouped English fragments consistently across split decimals", async () => {
  const sqlite = await createMigratedDb();
  const owner = "decimal-join-owner";
  const c = await store.createClassroom(owner, "Dosage Calibration");

  const s1 = crypto.randomUUID();
  const s2 = crypto.randomUUID();
  await store.saveSegments(owner, c.id, [
    { id: s1, offset_ms: 1500, english: "Dose 0", chinese: "", translation_group: [] },
    { id: s2, offset_ms: 2500, english: ".25 mg", chinese: "", translation_group: [] },
  ]);
  await store.saveSegments(owner, c.id, [
    {
      id: s1,
      offset_ms: 1500,
      english: "Dose 0",
      chinese: "剂量0.25毫克。",
      translation_group: [s1, s2],
    },
  ]);

  // FTS5 (>= 3 chars) matches "0.25"
  const ftsHit = await store.managedClassrooms(owner, false, "0.25", 0, "transcript");
  assert.equal(ftsHit.total, 1);
  assert.equal(ftsHit.classrooms[0].matches[0].source, "english");
  assert.equal(ftsHit.classrooms[0].matches[0].offset_ms, 1500);
  assert.ok(ftsHit.classrooms[0].matches[0].text.includes("Dose 0.25 mg"));

  // Short LIKE (< 3 chars) must also match "0." and NOT match spurious space "0 ."
  const likeShortHit = await store.managedClassrooms(owner, false, "0.", 0, "transcript");
  assert.equal(likeShortHit.total, 1);
  assert.equal(likeShortHit.classrooms[0].id, c.id);
  assert.equal(likeShortHit.classrooms[0].matches[0].source, "english");
  assert.equal(likeShortHit.classrooms[0].matches[0].offset_ms, 1500);
  assert.ok(likeShortHit.classrooms[0].matches[0].text.includes("Dose 0.25 mg"));

  const likeSpuriousSpace = await store.managedClassrooms(owner, false, "0 .", 0, "transcript");
  assert.equal(likeSpuriousSpace.total, 0);

  // Pre-0008 missing-FTS LIKE fallback must also join consistently for both "0.25" and "0."
  sqlite.exec("DROP TABLE classroom_search_fts");
  const fallbackDecimal = await store.managedClassrooms(owner, false, "0.25", 0, "transcript");
  assert.equal(fallbackDecimal.total, 1);
  assert.ok(fallbackDecimal.classrooms[0].matches[0].text.includes("Dose 0.25 mg"));

  const fallbackShort = await store.managedClassrooms(owner, false, "0.", 0, "transcript");
  assert.equal(fallbackShort.total, 1);
  assert.ok(fallbackShort.classrooms[0].matches[0].text.includes("Dose 0.25 mg"));

  const fallbackSpurious = await store.managedClassrooms(owner, false, "0 .25", 0, "transcript");
  assert.equal(fallbackSpurious.total, 0);

  sqlite.close();
});

test("readClassroom with limit=400 and limit=1000 keeps D1 queries bounded and preserves translation_group boundaries", async () => {
  const executed = [];
  const sqlite = await createMigratedDb((sql) => executed.push(sql));
  const owner = "large-page-owner";
  const c = await store.createClassroom(owner, "Three-Hour Lecture");

  const insert = sqlite.prepare(
    "INSERT INTO segments(id,classroom_id,owner,offset_ms,english,chinese,translation_group,translation_anchor_id) VALUES (?,?,?,?,?,?,?,?)",
  );
  const segIds = Array.from({ length: 3000 }, (_, i) => `seg-${String(i).padStart(4, "0")}`);
  sqlite.exec("BEGIN");
  for (let i = 0; i < 3000; i++) {
    insert.run(
      segIds[i],
      c.id,
      owner,
      i * 3600,
      `Lecture sentence ${i}`,
      `课堂句 ${i}`,
      "[]",
      null,
    );
  }
  sqlite.exec("COMMIT");

  // 1. Plain 3,000-segment load at safe default limit=400 -> 8 pages, 17 D1 statements (3 on page 1 + 2 * 7)
  executed.length = 0;
  let cursor = 0;
  let pages = 0;
  const loaded400 = [];
  while (cursor !== null) {
    const page = await store.readClassroom(owner, c.id, cursor, 400, cursor === 0);
    loaded400.push(...page.segments);
    cursor = page.nextCursor;
    pages++;
  }
  assert.equal(pages, 8);
  assert.equal(loaded400.length, 3000);
  assert.equal(
    executed.length,
    17,
    `Expected 17 D1 statements across 8 pages of 400, got ${executed.length}`,
  );

  // 2. Plain 3,000-segment load at limit=1000 -> 3 HTTP pages via internal <=400-row D1 chunks
  executed.length = 0;
  cursor = 0;
  pages = 0;
  const loaded1000 = [];
  while (cursor !== null) {
    const page = await store.readClassroom(owner, c.id, cursor, 1000, cursor === 0);
    loaded1000.push(...page.segments);
    cursor = page.nextCursor;
    pages++;
  }
  assert.equal(pages, 3);
  assert.equal(loaded1000.length, 3000);

  // 3. translation_group straddling the 1,000-segment boundary (indices 999, 1000, 1001) must not split
  const crossGroupIds = [segIds[999], segIds[1000], segIds[1001]];
  sqlite
    .prepare(
      "UPDATE segments SET chinese=?, translation_group=?, translation_anchor_id=? WHERE id=?",
    )
    .run("跨页合并译文", JSON.stringify(crossGroupIds), segIds[999], segIds[999]);
  sqlite
    .prepare(
      "UPDATE segments SET chinese='', translation_group='[]', translation_anchor_id=? WHERE id IN (?, ?)",
    )
    .run(segIds[999], segIds[1000], segIds[1001]);

  const page1 = await store.readClassroom(owner, c.id, 0, 1000, true);
  assert.equal(
    page1.segments.length,
    1002,
    "page 1 must include the 2 trailingGroupRemainder rows so the group does not split",
  );
  assert.deepEqual(page1.segments[999].translation_group, crossGroupIds);
  assert.equal(page1.segments[1000].id, segIds[1000]);
  assert.equal(page1.segments[1001].id, segIds[1001]);
  assert.equal(page1.nextCursor, page1.segments[1001].seq);

  const page2 = await store.readClassroom(owner, c.id, page1.nextCursor, 1000, false);
  assert.equal(page2.segments[0].id, segIds[1002]);
  assert.equal(page2.segments.length, 1000);

  const page3 = await store.readClassroom(owner, c.id, page2.nextCursor, 1000, false);
  assert.equal(page3.segments.length, 998);
  assert.equal(page3.nextCursor, null);

  const combinedIds = [
    ...page1.segments,
    ...page2.segments,
    ...page3.segments,
  ].map((s) => s.id);
  assert.deepEqual(combinedIds, segIds);

  sqlite.close();
});

test("readClassroomTranscriptForSummary uses bounded seq-based batches with idx_segments_owner_classroom_seq and active-owner check in every batch", async () => {
  const executed = [];
  const sqlite = await createMigratedDb((sql) => executed.push(sql));
  const owner = "summary-bounded-owner";
  const otherOwner = "summary-other-owner";
  const c = await store.createClassroom(owner, "Summary Bounded Lecture");

  const insert = sqlite.prepare(
    "INSERT INTO segments(id,classroom_id,owner,offset_ms,english,chinese,translation_group,translation_anchor_id) VALUES (?,?,?,?,?,?,?,?)",
  );
  sqlite.exec("BEGIN");
  for (let i = 0; i < 3000; i++) {
    const id = `sum-seg-${String(i).padStart(4, "0")}`;
    insert.run(
      id,
      c.id,
      owner,
      i * 3000,
      `Summary source ${i}`,
      `总结译文 ${i}`,
      i === 0 ? JSON.stringify([id]) : "[]",
      i === 0 ? id : null,
    );
  }
  sqlite.exec("COMMIT");

  executed.length = 0;
  const result = await store.readClassroomTranscriptForSummary(owner, c.id);
  assert.equal(result.classroom.id, c.id);
  assert.equal(result.segments.length, 3000);
  assert.equal(result.segments[0].id, "sum-seg-0000");
  assert.deepEqual(result.segments[0].translation_group, ["sum-seg-0000"]);
  assert.equal(result.segments[2999].id, "sum-seg-2999");
  assert.deepEqual(result.segments[2999].translation_group, []);
  // 8 bounded batches of 400 rows = 16 statements (classroom/exists + bounded segment SELECT per batch)
  assert.equal(
    executed.length,
    16,
    `Expected 16 D1 statements across 8 bounded batches of 400, got ${executed.length}`,
  );

  // Verify every segments SELECT is bounded with LIMIT and uses idx_segments_owner_classroom_seq without scan or temp B-tree
  const segmentSqls = executed.filter((sql) => /FROM segments\b/i.test(sql));
  assert.equal(segmentSqls.length, 8);
  for (const segmentsSql of segmentSqls) {
    assert.match(segmentsSql, /\bLIMIT \?/i);
    const plan = sqlite
      .prepare("EXPLAIN QUERY PLAN " + segmentsSql)
      .all()
      .map((r) => r.detail);
    assert.ok(
      plan.some((line) =>
        /SEARCH segments USING INDEX idx_segments_owner_classroom_seq \(owner=\? AND classroom_id=\? AND seq>\?\)/i.test(
          line,
        ),
      ),
      `Expected segments query to use idx_segments_owner_classroom_seq:\n${plan.join("\n")}\nSQL: ${segmentsSql}`,
    );
    assert.ok(
      !plan.some((line) => /\bSCAN segments\b|\bTEMP B-TREE\b/i.test(line)),
      `Unexpected scan or temp B-tree in summary segments query:\n${plan.join("\n")}\nSQL: ${segmentsSql}`,
    );
  }

  // Foreign owner and missing classroom fail with 404 after 1 batch
  executed.length = 0;
  await assert.rejects(
    () => store.readClassroomTranscriptForSummary(otherOwner, c.id),
    (err) => err.status === 404,
  );
  assert.equal(executed.length, 2);

  executed.length = 0;
  await assert.rejects(
    () => store.readClassroomTranscriptForSummary(owner, crypto.randomUUID()),
    (err) => err.status === 404,
  );
  assert.equal(executed.length, 2);

  sqlite.close();
});

test("large-text 1,000-row classroom (12,000 ASCII + 16,000 Chinese chars/row) stays under D1 50 MB per-query cap across summary, default, and limit=1000 reads with translation groups intact", async () => {
  const D1_RESULT_CAP_BYTES = 50 * 1024 * 1024;
  const sqlite = await createMigratedDb();
  const owner = "large-text-owner";
  const c = await store.createClassroom(owner, "Large Text D1 Cap Lecture");

  const english12k = "A".repeat(12000);
  const chinese16k = "中".repeat(16000);
  const segIds = Array.from(
    { length: 1000 },
    (_, i) => `big-seg-${String(i).padStart(4, "0")}`,
  );
  // Group straddling the 400-row chunk boundary (indices 399, 400, 401)
  const boundaryGroup = [segIds[399], segIds[400], segIds[401]];

  const insert = sqlite.prepare(
    "INSERT INTO segments(id,classroom_id,owner,offset_ms,english,chinese,translation_group,translation_anchor_id) VALUES (?,?,?,?,?,?,?,?)",
  );
  sqlite.exec("BEGIN");
  for (let i = 0; i < 1000; i++) {
    const isAnchor = i === 399;
    const isCovered = i === 400 || i === 401;
    insert.run(
      segIds[i],
      c.id,
      owner,
      i * 1000,
      english12k,
      isCovered ? "" : chinese16k,
      isAnchor ? JSON.stringify(boundaryGroup) : "[]",
      isAnchor || isCovered ? segIds[399] : null,
    );
  }
  sqlite.exec("COMMIT");

  // Wrap activeDb to enforce a strict 50 MB per-statement result size cap
  const baseAdapter = activeDb;
  let peakStatementBytes = 0;
  function enforceD1Cap(res) {
    const bytes = Buffer.byteLength(JSON.stringify(res.results), "utf8");
    if (bytes > peakStatementBytes) peakStatementBytes = bytes;
    if (bytes > D1_RESULT_CAP_BYTES) {
      throw new Error(
        `D1 result size limit exceeded: ${bytes} bytes > ${D1_RESULT_CAP_BYTES} bytes`,
      );
    }
    return res;
  }
  activeDb = {
    prepare(sql) {
      const stmt = baseAdapter.prepare(sql);
      return {
        bind(...params) {
          const bound = stmt.bind(...params);
          return {
            ...bound,
            async all() {
              return enforceD1Cap(await bound.all());
            },
          };
        },
      };
    },
    async batch(stmts) {
      const results = await baseAdapter.batch(stmts);
      for (const res of results) {
        enforceD1Cap(res);
      }
      return results;
    },
  };

  try {
    // 1. readClassroomTranscriptForSummary stays well under 50 MB per query
    peakStatementBytes = 0;
    const summary = await store.readClassroomTranscriptForSummary(owner, c.id);
    assert.equal(summary.segments.length, 1000);
    assert.deepEqual(
      summary.segments.map((s) => s.id),
      segIds,
    );
    assert.ok(
      peakStatementBytes < D1_RESULT_CAP_BYTES,
      `Summary query exceeded 50 MB cap: ${peakStatementBytes}`,
    );

    // 2. readClassroom with safe default limit=400 stays under 50 MB and keeps translation_group intact
    peakStatementBytes = 0;
    const pages400 = [];
    let cursor = 0;
    while (cursor !== null) {
      const page = await store.readClassroom(
        owner,
        c.id,
        cursor,
        400,
        cursor === 0,
      );
      pages400.push(page);
      cursor = page.nextCursor;
    }
    assert.equal(
      pages400[0].segments.length,
      402,
      "page 1 must keep the boundary translation_group [399, 400, 401] intact",
    );
    assert.deepEqual(pages400[0].segments[399].translation_group, boundaryGroup);
    assert.deepEqual(
      pages400.flatMap((p) => p.segments.map((s) => s.id)),
      segIds,
    );
    assert.ok(
      peakStatementBytes < D1_RESULT_CAP_BYTES,
      `limit=400 query exceeded 50 MB cap: ${peakStatementBytes}`,
    );

    // 3. readClassroom with explicit limit=1000 also chunks safely under 50 MB and keeps translation_group intact
    peakStatementBytes = 0;
    const pages1000 = [];
    cursor = 0;
    while (cursor !== null) {
      const page = await store.readClassroom(
        owner,
        c.id,
        cursor,
        1000,
        cursor === 0,
      );
      pages1000.push(page);
      cursor = page.nextCursor;
    }
    assert.ok(
      pages1000.length >= 3,
      `expected large-text limit=1000 read to chunk across multiple pages, got ${pages1000.length}`,
    );
    assert.equal(
      pages1000[0].segments.length,
      402,
      "chunked limit=1000 page 1 must keep boundary translation_group intact",
    );
    assert.deepEqual(pages1000[0].segments[399].translation_group, boundaryGroup);
    assert.deepEqual(
      pages1000.flatMap((p) => p.segments.map((s) => s.id)),
      segIds,
    );
    assert.ok(
      peakStatementBytes < D1_RESULT_CAP_BYTES,
      `limit=1000 query exceeded 50 MB cap: ${peakStatementBytes}`,
    );
  } finally {
    activeDb = baseAdapter;
    sqlite.close();
  }
});

test("soft-deleting a classroom between batches returns 404 in readClassroomTranscriptForSummary and readClassroom", async () => {
  const sqlite = await createMigratedDb();
  const owner = "soft-delete-race-owner";

  async function seedClassroom(title, count, withBoundaryGroup = false) {
    const c = await store.createClassroom(owner, title);
    const insert = sqlite.prepare(
      "INSERT INTO segments(id,classroom_id,owner,offset_ms,english,chinese,translation_group,translation_anchor_id) VALUES (?,?,?,?,?,?,?,?)",
    );
    sqlite.exec("BEGIN");
    for (let i = 0; i < count; i++) {
      const id = `${c.id.slice(0, 8)}-seg-${String(i).padStart(4, "0")}`;
      const isAnchor = withBoundaryGroup && i === 399;
      const isCovered = withBoundaryGroup && (i === 400 || i === 401);
      const groupIds = isAnchor
        ? [
            `${c.id.slice(0, 8)}-seg-0399`,
            `${c.id.slice(0, 8)}-seg-0400`,
            `${c.id.slice(0, 8)}-seg-0401`,
          ]
        : [];
      insert.run(
        id,
        c.id,
        owner,
        i * 1000,
        `Segment ${i}`,
        isCovered ? "" : `片段 ${i}`,
        JSON.stringify(groupIds),
        isAnchor || isCovered ? `${c.id.slice(0, 8)}-seg-0399` : null,
      );
    }
    sqlite.exec("COMMIT");
    return c;
  }

  const baseAdapter = activeDb;
  try {
    // 1. Soft-delete between batch 1 and batch 2 in readClassroomTranscriptForSummary -> 404
    const c1 = await seedClassroom("Summary Delete Race", 900);
    let batchCount = 0;
    activeDb = {
      prepare: baseAdapter.prepare.bind(baseAdapter),
      async batch(stmts) {
        batchCount++;
        if (batchCount === 2) {
          sqlite
            .prepare("UPDATE classrooms SET deleted_at=? WHERE id=? AND owner=?")
            .run(new Date().toISOString(), c1.id, owner);
        }
        return baseAdapter.batch(stmts);
      },
    };
    await assert.rejects(
      () => store.readClassroomTranscriptForSummary(owner, c1.id),
      (err) => err?.status === 404,
      "readClassroomTranscriptForSummary must return 404 if classroom is soft-deleted between batches",
    );
    assert.equal(batchCount, 2);

    // 2. Soft-delete between internal chunk 1 and chunk 2 in readClassroom(limit=1000) -> 404
    activeDb = baseAdapter;
    const c2 = await seedClassroom("ReadClassroom Chunk Delete Race", 900);
    batchCount = 0;
    activeDb = {
      prepare: baseAdapter.prepare.bind(baseAdapter),
      async batch(stmts) {
        batchCount++;
        if (batchCount === 2) {
          sqlite
            .prepare("UPDATE classrooms SET deleted_at=? WHERE id=? AND owner=?")
            .run(new Date().toISOString(), c2.id, owner);
        }
        return baseAdapter.batch(stmts);
      },
    };
    await assert.rejects(
      () => store.readClassroom(owner, c2.id, 0, 1000, true),
      (err) => err?.status === 404,
      "readClassroom(limit=1000) must return 404 if classroom is soft-deleted between chunks",
    );
    assert.equal(batchCount, 2);

    // 3. Soft-delete right before trailingGroupRemainder batch in readClassroom(limit=400) -> 404
    activeDb = baseAdapter;
    const c3 = await seedClassroom("Trailing Group Delete Race", 450, true);
    batchCount = 0;
    activeDb = {
      prepare: baseAdapter.prepare.bind(baseAdapter),
      async batch(stmts) {
        batchCount++;
        if (batchCount === 2) {
          sqlite
            .prepare("UPDATE classrooms SET deleted_at=? WHERE id=? AND owner=?")
            .run(new Date().toISOString(), c3.id, owner);
        }
        return baseAdapter.batch(stmts);
      },
    };
    await assert.rejects(
      () => store.readClassroom(owner, c3.id, 0, 400, true),
      (err) => err?.status === 404,
      "readClassroom must return 404 if classroom is soft-deleted before trailingGroupRemainder",
    );
    assert.equal(batchCount, 2);
  } finally {
    activeDb = baseAdapter;
    sqlite.close();
  }
});

test("short-query LIKE search preserves totals, ranking weights, tie-breaking, snippet priority, grouped English joins, trash isolation, and out-of-range offsets across all scopes", async () => {
  const sqlite = await createMigratedDb();
  try {
    const owner = "like-equiv-owner";
    const otherOwner = "like-other-owner";
    const insertClassroom = sqlite.prepare(
      "INSERT INTO classrooms(id,owner,title,created_at,notes,revision,deleted_at) VALUES (?,?,?,?,?,?,?)",
    );
    const insertSegment = sqlite.prepare(
      "INSERT INTO segments(id,classroom_id,owner,offset_ms,english,chinese,translation_group,translation_anchor_id) VALUES (?,?,?,?,?,?,?,?)",
    );
    const insertAnalysis = sqlite.prepare(
      "INSERT INTO analyses(id,classroom_id,owner,title,content,created_at) VALUES (?,?,?,?,?,?)",
    );

    // Seed 33 active classrooms matching "矩阵" with distinct ranking weights and ties:
    // - rank-title: title match only -> weight 3.0
    // - rank-multi: title (3.0) + notes (1.5) + summary (1.3) + chinese (1.0) + chinese (1.0) = 7.8, 5 hits -> snippets capped at 3 ordered by source_order (chinese@1000, chinese@2000, notes)
    // - rank-notes: notes match only -> weight 1.5
    // - rank-summary: summary match only -> weight 1.3
    // - rank-tie-b & rank-tie-a: both chinese match only (weight 1.0) with identical created_at -> tie-break id DESC (rank-tie-b before rank-tie-a)
    // - bulk-00..bulk-26 (27 classrooms): chinese match (weight 1.0) with older created_at -> total = 33 (> 30 page size)
    insertClassroom.run(
      "rank-multi",
      owner,
      "矩阵综合课",
      "2026-01-10T00:00:00.000Z",
      "笔记包含矩阵性质",
      1,
      null,
    );
    insertSegment.run(
      "seg-multi-2",
      "rank-multi",
      owner,
      2000,
      "Second English line",
      "第二个矩阵字幕",
      "[]",
      null,
    );
    insertSegment.run(
      "seg-multi-1",
      "rank-multi",
      owner,
      1000,
      "First English line",
      "第一个矩阵字幕",
      "[]",
      null,
    );
    insertAnalysis.run(
      "ana-multi",
      "rank-multi",
      owner,
      "总结标题",
      "总结中的矩阵推导",
      "2026-01-10T01:00:00.000Z",
    );

    insertClassroom.run(
      "rank-title",
      owner,
      "矩阵标题优先",
      "2026-01-09T00:00:00.000Z",
      "",
      1,
      null,
    );

    insertClassroom.run(
      "rank-notes",
      owner,
      "普通标题A",
      "2026-01-09T00:00:00.000Z",
      "重点复习矩阵分解",
      1,
      null,
    );

    insertClassroom.run(
      "rank-summary",
      owner,
      "普通标题B",
      "2026-01-09T00:00:00.000Z",
      "",
      1,
      null,
    );
    insertAnalysis.run(
      "ana-summary",
      "rank-summary",
      owner,
      "矩阵摘要",
      "正文不含关键词",
      "2026-01-09T01:00:00.000Z",
    );

    insertClassroom.run(
      "rank-tie-a",
      owner,
      "普通标题C",
      "2026-01-08T12:00:00.000Z",
      "",
      1,
      null,
    );
    insertSegment.run(
      "seg-tie-a",
      "rank-tie-a",
      owner,
      500,
      "Tie A",
      "矩阵A",
      "[]",
      null,
    );

    insertClassroom.run(
      "rank-tie-b",
      owner,
      "普通标题D",
      "2026-01-08T12:00:00.000Z",
      "",
      1,
      null,
    );
    insertSegment.run(
      "seg-tie-b",
      "rank-tie-b",
      owner,
      500,
      "Tie B",
      "矩阵B",
      "[]",
      null,
    );

    for (let i = 0; i < 27; i++) {
      const id = `bulk-${String(i).padStart(2, "0")}`;
      const createdAt = `2026-01-01T00:${String(i).padStart(2, "0")}:00.000Z`;
      insertClassroom.run(id, owner, `Bulk ${i}`, createdAt, "", 1, null);
      insertSegment.run(
        `seg-bulk-${i}`,
        id,
        owner,
        100 * i,
        `Bulk english ${i}`,
        `批量矩阵字幕 ${i}`,
        "[]",
        null,
      );
    }

    // Grouped English fragments matching 2-char "0." across split decimal boundary
    insertClassroom.run(
      "grouped-en",
      owner,
      "Grouped English Class",
      "2026-01-11T00:00:00.000Z",
      "",
      1,
      null,
    );
    const g1 = "seg-grp-1";
    const g2 = "seg-grp-2";
    insertSegment.run(
      g1,
      "grouped-en",
      owner,
      4200,
      "Threshold 0",
      "阈值零点五",
      JSON.stringify([g1, g2]),
      g1,
    );
    insertSegment.run(
      g2,
      "grouped-en",
      owner,
      4800,
      ".5 percent",
      "",
      "[]",
      g1,
    );

    // Trash classrooms (2 matching "矩阵" with deleted_at ordering)
    insertClassroom.run(
      "trash-old",
      owner,
      "回收站矩阵旧",
      "2026-01-05T00:00:00.000Z",
      "",
      1,
      "2026-02-01T00:00:00.000Z",
    );
    insertClassroom.run(
      "trash-new",
      owner,
      "回收站矩阵新",
      "2026-01-04T00:00:00.000Z",
      "",
      1,
      "2026-02-05T00:00:00.000Z",
    );

    // Other owner isolation
    insertClassroom.run(
      "other-owner-class",
      otherOwner,
      "矩阵隔离测试",
      "2026-01-20T00:00:00.000Z",
      "矩阵笔记",
      1,
      null,
    );

    // 1. Scope "all" page 1: verifies ranking weights, tie-breaking, snippet cap & priority, and nextOffset
    const allPage1 = await store.managedClassrooms(owner, false, "矩阵", 0, "all");
    assert.equal(allPage1.total, 33);
    assert.equal(allPage1.classrooms.length, 30);
    assert.equal(allPage1.nextOffset, 30);
    assert.deepEqual(
      allPage1.classrooms.slice(0, 6).map((c) => c.id),
      [
        "rank-multi",
        "rank-title",
        "rank-notes",
        "rank-summary",
        "rank-tie-b",
        "rank-tie-a",
      ],
    );
    const multi = allPage1.classrooms[0];
    assert.equal(multi.match_count, 5);
    assert.equal(multi.segment_count, 2);
    assert.equal(multi.analysis_count, 1);
    assert.equal(multi.has_notes, 1);
    assert.equal(multi.excerpt, "Second English line");
    assert.equal("total_count" in multi, false);
    assert.equal("snippets_json" in multi, false);
    assert.deepEqual(
      multi.matches.map((m) => ({ source: m.source, offset_ms: m.offset_ms })),
      [
        { source: "chinese", offset_ms: 1000 },
        { source: "chinese", offset_ms: 2000 },
        { source: "notes", offset_ms: null },
      ],
    );

    // 2. Scope "all" page 2 and out-of-range offset preserve exact total
    const allPage2 = await store.managedClassrooms(owner, false, "矩阵", 30, "all");
    assert.equal(allPage2.total, 33);
    assert.equal(allPage2.classrooms.length, 3);
    assert.equal(allPage2.nextOffset, null);
    assert.deepEqual(
      allPage2.classrooms.map((c) => c.id),
      ["bulk-02", "bulk-01", "bulk-00"],
    );

    const outOfRange = await store.managedClassrooms(owner, false, "矩阵", 60, "all");
    assert.equal(outOfRange.total, 33);
    assert.deepEqual(outOfRange.classrooms, []);
    assert.equal(outOfRange.nextOffset, null);

    // 3. Individual scopes: transcript, notes, summary
    const transcriptRes = await store.managedClassrooms(
      owner,
      false,
      "矩阵",
      0,
      "transcript",
    );
    assert.equal(transcriptRes.total, 30);
    assert.equal(transcriptRes.classrooms[0].id, "rank-multi");
    assert.equal(transcriptRes.classrooms[0].match_count, 2);
    assert.equal(transcriptRes.nextOffset, null);

    const notesRes = await store.managedClassrooms(owner, false, "矩阵", 0, "notes");
    assert.equal(notesRes.total, 2);
    assert.deepEqual(
      notesRes.classrooms.map((c) => c.id),
      ["rank-multi", "rank-notes"],
    );
    assert.equal(notesRes.classrooms[0].matches[0].source, "notes");

    const notesOutOfRange = await store.managedClassrooms(
      owner,
      false,
      "矩阵",
      10,
      "notes",
    );
    assert.equal(notesOutOfRange.total, 2);
    assert.deepEqual(notesOutOfRange.classrooms, []);
    assert.equal(notesOutOfRange.nextOffset, null);

    const summaryRes = await store.managedClassrooms(
      owner,
      false,
      "矩阵",
      0,
      "summary",
    );
    assert.equal(summaryRes.total, 2);
    assert.deepEqual(
      summaryRes.classrooms.map((c) => c.id),
      ["rank-multi", "rank-summary"],
    );
    assert.equal(summaryRes.classrooms[0].matches[0].source, "summary");

    // 4. Trash view respects deleted_at filter and deleted_at DESC ordering
    const trashRes = await store.managedClassrooms(owner, true, "矩阵", 0, "all");
    assert.equal(trashRes.total, 2);
    assert.deepEqual(
      trashRes.classrooms.map((c) => c.id),
      ["trash-new", "trash-old"],
    );
    assert.equal(trashRes.nextOffset, null);

    const trashOutOfRange = await store.managedClassrooms(owner, true, "矩阵", 30, "all");
    assert.equal(trashOutOfRange.total, 2);
    assert.deepEqual(trashOutOfRange.classrooms, []);
    assert.equal(trashOutOfRange.nextOffset, null);

    // 5. Grouped English fragment matching via joinEnglishFragments
    const groupedRes = await store.managedClassrooms(
      owner,
      false,
      "0.",
      0,
      "transcript",
    );
    assert.equal(groupedRes.total, 1);
    assert.deepEqual(
      groupedRes.classrooms.map((c) => c.id),
      ["grouped-en"],
    );
    assert.equal(groupedRes.classrooms[0].matches[0].source, "english");
    assert.equal(groupedRes.classrooms[0].matches[0].offset_ms, 4200);
    assert.match(
      groupedRes.classrooms[0].matches[0].text,
      /Threshold 0\.5 percent/,
    );

    // 6. Zero-match query
    const zeroRes = await store.managedClassrooms(owner, false, "无", 0, "all");
    assert.equal(zeroRes.total, 0);
    assert.deepEqual(zeroRes.classrooms, []);
    assert.equal(zeroRes.nextOffset, null);
  } finally {
    sqlite.close();
  }
});

test("searchClassroomsLike executes a single WITH hits AS MATERIALIZED statement instead of triple hitsCte evaluation", async () => {
  const queries = [];
  const batches = [];
  const sqlite = await createMigratedDb(
    (sql, params) => queries.push({ sql, params }),
    (stmts) => batches.push(stmts),
  );

  try {
    const owner = "like-qcount-owner";
    sqlite
      .prepare(
        "INSERT INTO classrooms(id,owner,title,created_at,notes,revision,deleted_at) VALUES (?,?,?,?,?,?,?)",
      )
      .run(
        "c-qcount",
        owner,
        "矩阵课程",
        "2026-01-01T00:00:00.000Z",
        "矩阵笔记",
        1,
        null,
      );
    sqlite
      .prepare(
        "INSERT INTO segments(id,classroom_id,owner,offset_ms,english,chinese) VALUES (?,?,?,?,?,?)",
      )
      .run("s-qcount", "c-qcount", owner, 1000, "AI lecture", "矩阵字幕");
    sqlite
      .prepare(
        "INSERT INTO analyses(id,classroom_id,owner,title,content,created_at) VALUES (?,?,?,?,?,?)",
      )
      .run(
        "a-qcount",
        "c-qcount",
        owner,
        "矩阵总结",
        "矩阵正文",
        "2026-01-01T01:00:00.000Z",
      );

    // Scopes "all" and "transcript": at most 2 SQL statements total (1 grouped English scan + 1 materialized hits query)
    for (const scope of ["all", "transcript"]) {
      queries.length = 0;
      batches.length = 0;
      const res = await store.managedClassrooms(owner, false, "矩阵", 0, scope);
      assert.equal(res.total, 1);
      assert.equal(res.classrooms.length, 1);
      assert.ok(res.classrooms[0].matches.length >= 1);

      const hitsStmts = queries.filter((q) => /\bWITH\s+hits\s+AS\b/i.test(q.sql));
      assert.equal(
        hitsStmts.length,
        1,
        `Scope "${scope}" must evaluate hitsCte once, got ${hitsStmts.length}`,
      );
      assert.match(
        hitsStmts[0].sql,
        /\bWITH\s+hits\s+AS\s+MATERIALIZED\b/i,
        `Scope "${scope}" must materialize hits CTE`,
      );
      assert.equal(
        queries.length,
        2,
        `Scope "${scope}" must execute 2 statements total (grouped scan + single materialized hits query), got ${queries.length}`,
      );
      assert.equal(batches.length, 1);
      assert.equal(batches[0].length, 1);
    }

    // Scopes "notes" and "summary": exactly 1 SQL statement total
    for (const scope of ["notes", "summary"]) {
      queries.length = 0;
      batches.length = 0;
      const res = await store.managedClassrooms(owner, false, "矩阵", 0, scope);
      assert.equal(res.total, 1);
      assert.equal(res.classrooms.length, 1);
      assert.equal(res.classrooms[0].matches.length, 1);

      const hitsStmts = queries.filter((q) => /\bWITH\s+hits\s+AS\b/i.test(q.sql));
      assert.equal(
        hitsStmts.length,
        1,
        `Scope "${scope}" must evaluate hitsCte once, got ${hitsStmts.length}`,
      );
      assert.match(
        hitsStmts[0].sql,
        /\bWITH\s+hits\s+AS\s+MATERIALIZED\b/i,
        `Scope "${scope}" must materialize hits CTE`,
      );
      assert.equal(
        queries.length,
        1,
        `Scope "${scope}" must execute exactly 1 statement total, got ${queries.length}`,
      );
      assert.equal(batches.length, 1);
      assert.equal(batches[0].length, 1);
    }

    // FTS5-missing fallback (3+ char query) also uses single materialized hits statement
    sqlite.exec("DROP TABLE classroom_search_fts");
    queries.length = 0;
    batches.length = 0;
    const fallbackRes = await store.managedClassrooms(
      owner,
      false,
      "矩阵总结",
      0,
      "summary",
    );
    assert.equal(fallbackRes.total, 1);
    assert.equal(fallbackRes.classrooms[0].id, "c-qcount");
    const fallbackHitsStmts = queries.filter((q) =>
      /\bWITH\s+hits\s+AS\b/i.test(q.sql),
    );
    assert.equal(fallbackHitsStmts.length, 1);
    assert.match(
      fallbackHitsStmts[0].sql,
      /\bWITH\s+hits\s+AS\s+MATERIALIZED\b/i,
    );
  } finally {
    sqlite.close();
  }
});

test("updateSegment updates single segment text, bumps segments_revision, enforces ownership, and syncs FTS5", async () => {
  const sqlite = await createMigratedDb();
  try {
    const owner = "owner-edit-1";
    const otherOwner = "owner-edit-2";
    const created = await store.createClassroom(owner, "Linear Algebra");
    const segId = crypto.randomUUID();
    await store.saveSegments(owner, created.id, [
      {
        id: segId,
        offset_ms: 12000,
        english: "Eigenvalus determine matrix stability.",
        chinese: "特征值决定矩阵稳定性。",
        translation_group: [],
      },
    ]);

    const before = await store.readClassroom(owner, created.id);
    const revBefore = before.classroom.segments_revision;

    // Ownership isolation
    await assert.rejects(
      () =>
        store.updateSegment(otherOwner, created.id, segId, {
          english: "Unauthorized edit",
          chinese: "未授权",
          expected_segments_revision: revBefore,
        }),
      (err) => err?.status === 404,
    );

    // Validation bounds
    await assert.rejects(
      () =>
        store.updateSegment(owner, created.id, segId, {
          english: "   ",
          chinese: "中文",
          expected_segments_revision: revBefore,
        }),
      (err) => err?.status === 400,
    );

    // Successful edit
    const updated = await store.updateSegment(owner, created.id, segId, {
      english: "Eigenvalues determine matrix stability.",
      chinese: "特征值决定了矩阵的稳定性。",
      expected_segments_revision: revBefore,
      expected_english: "Eigenvalus determine matrix stability.",
      expected_chinese: "特征值决定矩阵稳定性。",
    });
    assert.equal(updated.segment.english, "Eigenvalues determine matrix stability.");
    assert.equal(updated.segment.chinese, "特征值决定了矩阵的稳定性。");
    assert.deepEqual(updated.cleared_segment_ids, []);
    assert.equal(updated.segments_revision, revBefore + 1);

    // FTS5 matches new term and no longer matches removed typo
    const oldHit = await store.managedClassrooms(owner, false, "Eigenvalus", 0, "transcript");
    assert.equal(oldHit.total, 0);
    const newHit = await store.managedClassrooms(owner, false, "Eigenvalues", 0, "transcript");
    assert.equal(newHit.total, 1);
    assert.equal(newHit.classrooms[0].id, created.id);

    // Clearing Chinese deletes stale Chinese FTS5 entry
    const clearedZh = await store.updateSegment(owner, created.id, segId, {
      english: "Eigenvalues determine matrix stability.",
      chinese: "",
      expected_segments_revision: updated.segments_revision,
    });
    assert.equal(clearedZh.segment.chinese, "");
    const staleZhHit = await store.managedClassrooms(owner, false, "矩阵的稳定性", 0, "transcript");
    assert.equal(staleZhHit.total, 0);

    // Summary transcript reflects updated text
    const summaryData = await store.readClassroomTranscriptForSummary(owner, created.id);
    assert.equal(summaryData.segments[0].english, "Eigenvalues determine matrix stability.");
    assert.equal(summaryData.segments[0].chinese, "");
  } finally {
    sqlite.close();
  }
});

test("updateSegment atomically normalizes grouped multi-fragment rows and prevents stale FTS5 matches", async () => {
  const sqlite = await createMigratedDb();
  try {
    const owner = "owner-group-edit";
    const created = await store.createClassroom(owner, "Quantum Mechanics");
    const segA = crypto.randomUUID();
    const segB = crypto.randomUUID();
    await store.saveSegments(owner, created.id, [
      {
        id: segA,
        offset_ms: 5000,
        english: "Schrodinger equation describes",
        chinese: "薛定谔方程描述",
        translation_group: [],
      },
      {
        id: segB,
        offset_ms: 8000,
        english: "quantom wave evolution.",
        chinese: "量子波演化。",
        translation_group: [],
      },
    ]);
    await store.refineTranslations(
      owner,
      created.id,
      [
        { id: segA, english: "Schrodinger equation describes", chinese: "薛定谔方程描述", translation_group: [] },
        { id: segB, english: "quantom wave evolution.", chinese: "量子波演化。", translation_group: [] },
      ],
      [
        {
          ids: [segA, segB],
          translation: "薛定谔方程描述量子波演化。",
        },
      ],
    );

    const before = await store.readClassroom(owner, created.id);
    const revBefore = before.classroom.segments_revision;

    // Editing a follower row directly is rejected with 409
    await assert.rejects(
      () =>
        store.updateSegment(owner, created.id, segB, {
          english: "Should fail",
          chinese: "",
          expected_segments_revision: revBefore,
        }),
      (err) => err?.status === 409,
    );

    // Editing the anchor writes full edited sentence to anchor and clears follower English
    const updated = await store.updateSegment(owner, created.id, segA, {
      english: "Schrödinger equation describes quantum wave evolution.",
      chinese: "薛定谔方程精确描述量子波函数演化。",
      expected_segments_revision: revBefore,
      expected_english: "Schrodinger equation describes quantom wave evolution.",
      expected_chinese: "薛定谔方程描述量子波演化。",
    });
    assert.deepEqual(updated.cleared_segment_ids, [segB]);
    assert.equal(updated.segments_revision, revBefore + 1);

    const after = await store.readClassroom(owner, created.id);
    const rowA = after.segments.find((s) => s.id === segA);
    const rowB = after.segments.find((s) => s.id === segB);
    assert.equal(rowA.english, "Schrödinger equation describes quantum wave evolution.");
    assert.equal(rowB.english, "");
    assert.deepEqual(rowA.translation_group, [segA, segB]);

    // Old typo from follower fragment is gone from FTS5, new term is searchable
    const staleFollowerHit = await store.managedClassrooms(owner, false, "quantom", 0, "transcript");
    assert.equal(staleFollowerHit.total, 0);
    const updatedHit = await store.managedClassrooms(owner, false, "quantum wave evolution", 0, "transcript");
    assert.equal(updatedHit.total, 1);
    assert.equal(updatedHit.classrooms[0].id, created.id);
  } finally {
    sqlite.close();
  }
});

test("updateSegment returns 409 on stale expected_segments_revision or expected text without mutating DB or FTS5", async () => {
  const sqlite = await createMigratedDb();
  try {
    const owner = "owner-conflict-edit";
    const created = await store.createClassroom(owner, "Databases");
    const segId = crypto.randomUUID();
    await store.saveSegments(owner, created.id, [
      {
        id: segId,
        offset_ms: 1000,
        english: "Original sentence alpha.",
        chinese: "原始译文甲。",
        translation_group: [],
      },
    ]);
    const initial = await store.readClassroom(owner, created.id);
    const rev0 = initial.classroom.segments_revision;

    // Concurrent edit from another tab bumps revision
    const first = await store.updateSegment(owner, created.id, segId, {
      english: "Updated sentence beta.",
      chinese: "更新译文乙。",
      expected_segments_revision: rev0,
    });
    assert.equal(first.segments_revision, rev0 + 1);

    // Stale revision fails with 409
    await assert.rejects(
      () =>
        store.updateSegment(owner, created.id, segId, {
          english: "Stale overwrite gamma.",
          chinese: "过期覆盖丙。",
          expected_segments_revision: rev0,
        }),
      (err) => err?.status === 409,
    );

    // Stale expected_english fails with 409 even without revision
    await assert.rejects(
      () =>
        store.updateSegment(owner, created.id, segId, {
          english: "Stale overwrite delta.",
          chinese: "过期覆盖丁。",
          expected_english: "Original sentence alpha.",
        }),
      (err) => err?.status === 409,
    );

    // DB and FTS5 still contain beta, not gamma/delta
    const reloaded = await store.readClassroom(owner, created.id);
    assert.equal(reloaded.segments[0].english, "Updated sentence beta.");
    assert.equal(reloaded.classroom.segments_revision, rev0 + 1);
    const gammaHit = await store.managedClassrooms(owner, false, "gamma", 0, "transcript");
    assert.equal(gammaHit.total, 0);
    const betaHit = await store.managedClassrooms(owner, false, "beta", 0, "transcript");
    assert.equal(betaHit.total, 1);
  } finally {
    sqlite.close();
  }
});

test("saveSegments and refineTranslations return authoritative segments_revision across ungrouped, grouped, idempotent retries, 3,000-segment single-tab sessions, and concurrent writer gaps", async () => {
  const sqlite = await createMigratedDb();
  try {
    const owner = "owner-seg-rev-return";
    const room = await store.createClassroom(owner, "3-Hour Lecture");
    assert.equal(room.segments_revision, 0);

    // Empty save returns current segments_revision without bumping
    assert.deepEqual(await store.saveSegments(owner, room.id, []), {
      saved: 0,
      segments_revision: 0,
    });

    // Save 3,000 segments in 50-segment ungrouped batches (60 writes -> rev 60)
    let clientSegRev = room.segments_revision;
    const allSegments = [];
    for (let batchIdx = 0; batchIdx < 60; batchIdx++) {
      const batch = [];
      for (let j = 0; j < 50; j++) {
        const index = batchIdx * 50 + j;
        const seg = {
          id: crypto.randomUUID(),
          offset_ms: index * 3000,
          english: `Lecture sentence ${index}.`,
          chinese: `课堂译文 ${index}。`,
          translation_group: [],
        };
        batch.push(seg);
        allSegments.push(seg);
      }
      const res = await store.saveSegments(owner, room.id, batch);
      assert.equal(res.saved, 50);
      assert.equal(res.segments_revision, clientSegRev + 1);
      clientSegRev = res.segments_revision;
    }
    assert.equal(clientSegRev, 60);

    // Ungrouped retry with existing segment returns authoritative segments_revision
    const retryUngrouped = await store.saveSegments(owner, room.id, [
      allSegments[0],
    ]);
    assert.deepEqual(retryUngrouped, { saved: 1, segments_revision: 61 });
    clientSegRev = retryUngrouped.segments_revision;

    // Zero-change ungrouped batch (changes() === 0, e.g. conflicting foreign segment id)
    // still returns authoritative segments_revision without incrementing
    const otherRoom = await store.createClassroom(owner, "Other Room");
    const foreignSeg = {
      id: crypto.randomUUID(),
      offset_ms: 1000,
      english: "Foreign segment.",
      chinese: "其他课堂片段。",
      translation_group: [],
    };
    await store.saveSegments(owner, otherRoom.id, [foreignSeg]);
    const zeroChangeRes = await store.saveSegments(owner, room.id, [foreignSeg]);
    assert.deepEqual(zeroChangeRes, { saved: 0, segments_revision: 61 });

    // Grouped save increments segments_revision by 1
    const g1 = crypto.randomUUID();
    const g2 = crypto.randomUUID();
    const groupedRes = await store.saveSegments(owner, room.id, [
      {
        id: g1,
        offset_ms: 9_001_000,
        english: "Grouped A.",
        chinese: "分组译文 AB。",
        translation_group: [g1, g2],
      },
      {
        id: g2,
        offset_ms: 9_002_000,
        english: "Grouped B.",
        chinese: "",
        translation_group: [],
      },
    ]);
    assert.deepEqual(groupedRes, { saved: 2, segments_revision: 62 });
    clientSegRev = groupedRes.segments_revision;

    // Refinement pass increments segments_revision by 1 and returns authoritative revision
    const windowRows = allSegments.slice(0, 4);
    const expected = windowRows.map((r) => ({
      id: r.id,
      english: r.english,
      chinese: r.chinese,
      translation_group: [],
    }));
    const groups = [
      {
        ids: [windowRows[0].id, windowRows[1].id],
        translation: "润色合并译文 0-1。",
      },
      {
        ids: [windowRows[2].id, windowRows[3].id],
        translation: "润色合并译文 2-3。",
      },
    ];
    const refineRes = await store.refineTranslations(
      owner,
      room.id,
      expected,
      groups,
    );
    assert.deepEqual(refineRes, { saved: 4, segments_revision: 63 });
    clientSegRev = refineRes.segments_revision;

    // Idempotent refinement retry returns the same segments_revision without incrementing
    const retryRefine = await store.refineTranslations(
      owner,
      room.id,
      expected,
      groups,
    );
    assert.deepEqual(retryRefine, { saved: 4, segments_revision: 63 });

    // Single-tab post-stop poll with tracked segments_revision returns { unchanged: true }
    const pollAfterSingleTab = await store.readClassroomPoll(owner, room.id, {
      revision: 0,
      segmentsRevision: clientSegRev,
      analysisCount: 0,
      latestAnalysisId: "",
    });
    assert.deepEqual(pollAfterSingleTab, { unchanged: true });

    // Second tab writes a segment (rev -> 64), then first tab writes (rev -> 65)
    const tabBRes = await store.saveSegments(owner, room.id, [
      {
        id: crypto.randomUUID(),
        offset_ms: 9_005_000,
        english: "Tab B segment.",
        chinese: "标签页 B 译文。",
        translation_group: [],
      },
    ]);
    assert.equal(tabBRes.segments_revision, 64);

    const tabAAfterGap = await store.saveSegments(owner, room.id, [
      {
        id: crypto.randomUUID(),
        offset_ms: 9_006_000,
        english: "Tab A segment after gap.",
        chinese: "标签页 A 后续译文。",
        translation_group: [],
      },
    ]);
    assert.equal(tabAAfterGap.segments_revision, 65);
    assert.ok(
      tabAAfterGap.segments_revision > clientSegRev + 1,
      "Expected revision gap when a second writer advances segments_revision between writes",
    );

    // Keeping clientSegRev at 63 causes readClassroomPoll to detect the stale revision
    const pollAfterGap = await store.readClassroomPoll(owner, room.id, {
      revision: 0,
      segmentsRevision: clientSegRev,
      analysisCount: 0,
      latestAnalysisId: "",
    });
    assert.equal("unchanged" in pollAfterGap, false);
    assert.equal(pollAfterGap.classroom.segments_revision, 65);
  } finally {
    sqlite.close();
  }
});

test("updateSegment dissolves multi-member and single-member groups on empty or whitespace-only Chinese edits, deletes followers, cleans FTS5, and allows saveSegments draft recovery", async () => {
  const sqlite = await createMigratedDb();
  try {
    const owner = "owner-dissolve-group";
    const created = await store.createClassroom(owner, "Electromagnetism");
    const segA = crypto.randomUUID();
    const segB = crypto.randomUUID();
    const segC = crypto.randomUUID();

    await store.saveSegments(owner, created.id, [
      {
        id: segA,
        offset_ms: 1000,
        english: "Maxwell equations unify",
        chinese: "麦克斯韦方程组统一了",
        translation_group: [],
      },
      {
        id: segB,
        offset_ms: 3000,
        english: "elektromagnetic phenomena.",
        chinese: "电磁现象。",
        translation_group: [],
      },
      {
        id: segC,
        offset_ms: 6000,
        english: "Gauss law relates flux to charge.",
        chinese: "高斯定律将通量与电荷联系起来。",
        translation_group: [],
      },
    ]);

    await store.refineTranslations(
      owner,
      created.id,
      [
        {
          id: segA,
          english: "Maxwell equations unify",
          chinese: "麦克斯韦方程组统一了",
          translation_group: [],
        },
        {
          id: segB,
          english: "elektromagnetic phenomena.",
          chinese: "电磁现象。",
          translation_group: [],
        },
        {
          id: segC,
          english: "Gauss law relates flux to charge.",
          chinese: "高斯定律将通量与电荷联系起来。",
          translation_group: [],
        },
      ],
      [
        {
          ids: [segA, segB],
          translation: "麦克斯韦方程组统一了电磁现象。",
        },
        {
          ids: [segC],
          translation: "高斯定律描述电通量与电荷的关系。",
        },
      ],
    );

    const before = await store.readClassroom(owner, created.id);
    const revBefore = before.classroom.segments_revision;

    // Stale revision on empty-Chinese edit must reject with 409 without deleting follower or dissolving anchor
    await assert.rejects(
      () =>
        store.updateSegment(owner, created.id, segA, {
          english: "Maxwell equations unify electromagnetic phenomena.",
          chinese: "",
          expected_segments_revision: revBefore - 1,
        }),
      (err) => err?.status === 409,
    );
    const stillPresentB = sqlite
      .prepare("SELECT id, translation_anchor_id FROM segments WHERE id=?")
      .get(segB);
    assert.equal(stillPresentB?.id, segB);
    assert.equal(stillPresentB?.translation_anchor_id, segA);

    // 1. Empty Chinese edit on multi-member group dissolves metadata, deletes follower, and cleans FTS5
    const dissolvedMulti = await store.updateSegment(owner, created.id, segA, {
      english: "Maxwell equations unify electromagnetic phenomena.",
      chinese: "",
      expected_segments_revision: revBefore,
      expected_english: "Maxwell equations unify elektromagnetic phenomena.",
      expected_chinese: "麦克斯韦方程组统一了电磁现象。",
    });
    assert.deepEqual(dissolvedMulti.segment.translation_group, []);
    assert.deepEqual(dissolvedMulti.cleared_segment_ids, [segB]);
    assert.equal(dissolvedMulti.segments_revision, revBefore + 1);

    const dbRowA = sqlite
      .prepare(
        "SELECT english, chinese, translation_group, translation_anchor_id FROM segments WHERE id=?",
      )
      .get(segA);
    assert.equal(
      dbRowA.english,
      "Maxwell equations unify electromagnetic phenomena.",
    );
    assert.equal(dbRowA.chinese, "");
    assert.equal(dbRowA.translation_group, "[]");
    assert.equal(dbRowA.translation_anchor_id, null);

    const dbRowB = sqlite
      .prepare("SELECT id FROM segments WHERE id=?")
      .get(segB);
    assert.equal(dbRowB, undefined);

    // Old follower typo and cleared Chinese are absent from FTS5, while updated anchor English is searchable
    const staleFollowerTypo = await store.managedClassrooms(
      owner,
      false,
      "elektromagnetic",
      0,
      "transcript",
    );
    assert.equal(staleFollowerTypo.total, 0);
    const staleMultiZh = await store.managedClassrooms(
      owner,
      false,
      "麦克斯韦方程组统一了电磁现象",
      0,
      "transcript",
    );
    assert.equal(staleMultiZh.total, 0);
    const updatedMultiEn = await store.managedClassrooms(
      owner,
      false,
      "electromagnetic phenomena",
      0,
      "transcript",
    );
    assert.equal(updatedMultiEn.total, 1);

    // saveSegments now accepts explicit_retry draft Chinese recovery on the dissolved anchor
    await store.saveSegments(owner, created.id, [
      {
        id: segA,
        offset_ms: 1000,
        english: "Maxwell equations unify electromagnetic phenomena.",
        chinese: "重译后的麦克斯韦方程组。",
        translation_group: [],
        explicit_retry: true,
      },
    ]);
    const recoveredA = (await store.readClassroom(owner, created.id)).segments.find(
      (s) => s.id === segA,
    );
    assert.equal(recoveredA.chinese, "重译后的麦克斯韦方程组。");
    assert.deepEqual(recoveredA.translation_group, []);

    // 2. Whitespace-only Chinese edit on single-member refined group dissolves metadata without failing changes() check
    const revBeforeC = (await store.readClassroom(owner, created.id)).classroom
      .segments_revision;
    const dissolvedSingle = await store.updateSegment(owner, created.id, segC, {
      english: "Gauss law relates electric flux to charge.",
      chinese: "   ",
      expected_segments_revision: revBeforeC,
    });
    assert.deepEqual(dissolvedSingle.segment.translation_group, []);
    assert.deepEqual(dissolvedSingle.cleared_segment_ids, []);
    assert.equal(dissolvedSingle.segments_revision, revBeforeC + 1);

    const dbRowC = sqlite
      .prepare(
        "SELECT english, chinese, translation_group, translation_anchor_id FROM segments WHERE id=?",
      )
      .get(segC);
    assert.equal(dbRowC.translation_group, "[]");
    assert.equal(dbRowC.translation_anchor_id, null);

    const staleSingleZh = await store.managedClassrooms(
      owner,
      false,
      "电通量与电荷的关系",
      0,
      "transcript",
    );
    assert.equal(staleSingleZh.total, 0);

    // saveSegments accepts explicit_retry draft Chinese recovery on the dissolved single-member anchor
    await store.saveSegments(owner, created.id, [
      {
        id: segC,
        offset_ms: 6000,
        english: "Gauss law relates electric flux to charge.",
        chinese: "高斯定律重译。",
        translation_group: [],
        explicit_retry: true,
      },
    ]);
    const recoveredC = (await store.readClassroom(owner, created.id)).segments.find(
      (s) => s.id === segC,
    );
    assert.equal(recoveredC.chinese, "高斯定律重译。");
  } finally {
    sqlite.close();
  }
});

test("updateSegment without expected_segments_revision succeeds after unrelated live saveSegments while still rejecting same-segment and group conflicts with 409", async () => {
  const sqlite = await createMigratedDb();
  try {
    const owner = "owner-per-seg-conflict";
    const room = await store.createClassroom(owner, "Live Lecture");
    const s1 = crypto.randomUUID();
    const s2 = crypto.randomUUID();
    const s3 = crypto.randomUUID();

    await store.saveSegments(owner, room.id, [
      {
        id: s1,
        offset_ms: 1000,
        english: "Gradient decent.",
        chinese: "梯度下降。",
        translation_group: [],
      },
    ]);

    // Unrelated live speech s2 persists and bumps classroom-wide segments_revision.
    const liveSave = await store.saveSegments(owner, room.id, [
      {
        id: s2,
        offset_ms: 2000,
        english: "Live speech continues.",
        chinese: "",
        translation_group: [],
      },
    ]);
    assert.equal(liveSave.segments_revision, 2);

    // Editing untouched earlier segment s1 without expected_segments_revision succeeds (HTTP 200).
    const edited = await store.updateSegment(owner, room.id, s1, {
      english: "Gradient descent.",
      chinese: "梯度下降。",
      expected_english: "Gradient decent.",
      expected_chinese: "梯度下降。",
    });
    assert.equal(edited.segment.english, "Gradient descent.");
    assert.equal(edited.segments_revision, 3);

    // Concurrent edit to s1 with stale expected_english still fails with 409.
    await assert.rejects(
      () =>
        store.updateSegment(owner, room.id, s1, {
          english: "Window B stale edit.",
          chinese: "梯度下降。",
          expected_english: "Gradient decent.",
          expected_chinese: "梯度下降。",
        }),
      (err) => err?.status === 409,
    );

    // Concurrent edit to s1 with stale expected_chinese still fails with 409.
    await assert.rejects(
      () =>
        store.updateSegment(owner, room.id, s1, {
          english: "Gradient descent.",
          chinese: "窗口 B 覆盖译文。",
          expected_english: "Gradient descent.",
          expected_chinese: "旧译文。",
        }),
      (err) => err?.status === 409,
    );

    // Merging s3 into s2 via refineTranslations rejects editing follower s3 with 409.
    await store.saveSegments(owner, room.id, [
      {
        id: s2,
        offset_ms: 2000,
        english: "Live speech continues.",
        chinese: "实时语音继续。",
        translation_group: [],
      },
      {
        id: s3,
        offset_ms: 3000,
        english: "More live speech.",
        chinese: "更多实时语音。",
        translation_group: [],
      },
    ]);
    await store.refineTranslations(
      owner,
      room.id,
      [
        {
          id: s2,
          english: "Live speech continues.",
          chinese: "实时语音继续。",
        },
        {
          id: s3,
          english: "More live speech.",
          chinese: "更多实时语音。",
        },
      ],
      [
        {
          ids: [s2, s3],
          translation: "实时语音继续，还有更多实时语音。",
        },
      ],
    );

    await assert.rejects(
      () =>
        store.updateSegment(owner, room.id, s3, {
          english: "More live speech edited.",
          chinese: "更多实时语音。",
          expected_english: "More live speech.",
          expected_chinese: "更多实时语音。",
        }),
      (err) => err?.status === 409,
    );
  } finally {
    sqlite.close();
  }
});

test("verifyBug1: updateSegment marks manually_edited and both saveSegments conflict paths protect manual edits without bumping segments_revision", async () => {
  const sqlite = await createMigratedDb();
  try {
    const owner = "manual-edit-protect-owner";
    const room = await store.createClassroom(owner, "Manual Edit Protection");

    // 1. Initial English segment persisted with empty chinese (segments_revision -> 1).
    const seg1 = crypto.randomUUID();
    const segUnedited = crypto.randomUUID();
    const initialRes = await store.saveSegments(owner, room.id, [
      {
        id: seg1,
        offset_ms: 1000,
        english: "Original English",
        chinese: "",
        translation_group: [],
      },
      {
        id: segUnedited,
        offset_ms: 2000,
        english: "Unedited English",
        chinese: "",
        translation_group: [],
      },
    ]);
    assert.equal(initialRes.segments_revision, 1);

    // 2. Manual edit commits English & Chinese (segments_revision -> 2, manually_edited = 1).
    const edited = await store.updateSegment(owner, room.id, seg1, {
      english: "Manual English",
      chinese: "Manual Chinese",
      expected_segments_revision: 1,
      expected_english: "Original English",
      expected_chinese: "",
    });
    assert.equal(edited.segments_revision, 2);
    assert.equal(edited.segment.manually_edited, true);

    const dbRowAfterEdit = sqlite
      .prepare("SELECT english, chinese, manually_edited FROM segments WHERE id=?")
      .get(seg1);
    assert.equal(dbRowAfterEdit.english, "Manual English");
    assert.equal(dbRowAfterEdit.chinese, "Manual Chinese");
    assert.equal(dbRowAfterEdit.manually_edited, 1);

    // 3. Delayed ungrouped saveSegments with Auto Draft Chinese must NOT overwrite manual text
    //    and must NOT bump segments_revision from 2 to 3.
    const delayedUngroupedRes = await store.saveSegments(owner, room.id, [
      {
        id: seg1,
        offset_ms: 1000,
        english: "Original English",
        chinese: "Auto Draft Chinese",
        translation_group: [],
      },
    ]);
    assert.equal(delayedUngroupedRes.saved, 0);
    assert.equal(delayedUngroupedRes.segments_revision, 2);

    const readAfterUngrouped = await store.readClassroom(owner, room.id);
    const seg1AfterUngrouped = readAfterUngrouped.segments.find((s) => s.id === seg1);
    assert.equal(seg1AfterUngrouped?.english, "Manual English");
    assert.equal(seg1AfterUngrouped?.chinese, "Manual Chinese");
    assert.equal(seg1AfterUngrouped?.manually_edited, true);

    // 4. Automatic draft translation STILL populates chinese for unedited segments.
    const draftForUnedited = await store.saveSegments(owner, room.id, [
      {
        id: segUnedited,
        offset_ms: 2000,
        english: "Unedited English",
        chinese: "自动草稿译文",
        translation_group: [],
      },
    ]);
    assert.equal(draftForUnedited.segments_revision, 3);
    const readAfterUneditedDraft = await store.readClassroom(owner, room.id);
    const uneditedRow = readAfterUneditedDraft.segments.find((s) => s.id === segUnedited);
    assert.equal(uneditedRow?.chinese, "自动草稿译文");
    assert.equal(uneditedRow?.manually_edited, undefined);

    // 5. Delayed mixed grouped + ungrouped saveSegments must ALSO leave manually edited seg1 untouched
    //    while saving the new grouped pair cleanly.
    const segG1 = crypto.randomUUID();
    const segG2 = crypto.randomUUID();
    const mixedRes = await store.saveSegments(owner, room.id, [
      {
        id: seg1,
        offset_ms: 1000,
        english: "Original English",
        chinese: "Mixed Batch Stale Draft",
        translation_group: [],
      },
      {
        id: segG1,
        offset_ms: 3000,
        english: "Grouped part one",
        chinese: "合并后的新译文。",
        translation_group: [segG1, segG2],
      },
      {
        id: segG2,
        offset_ms: 4000,
        english: "and part two.",
        chinese: "",
        translation_group: [],
      },
    ]);
    assert.equal(mixedRes.saved, 2);
    assert.equal(mixedRes.segments_revision, 4);

    const readAfterMixed = await store.readClassroom(owner, room.id);
    const seg1AfterMixed = readAfterMixed.segments.find((s) => s.id === seg1);
    const g1AfterMixed = readAfterMixed.segments.find((s) => s.id === segG1);
    assert.equal(seg1AfterMixed?.english, "Manual English");
    assert.equal(seg1AfterMixed?.chinese, "Manual Chinese");
    assert.equal(seg1AfterMixed?.manually_edited, true);
    assert.equal(g1AfterMixed?.chinese, "合并后的新译文。");
    assert.deepEqual(g1AfterMixed?.translation_group, [segG1, segG2]);
  } finally {
    sqlite.close();
  }
});

test("grouped saveSegments replay rejects overwriting a manually edited anchor or follower and keeps FTS and revision consistent", async () => {
  const sqlite = await createMigratedDb();
  try {
    const owner = "grouped-replay-owner";
    const room = await store.createClassroom(owner, "Grouped Replay Guard");

    const segA = crypto.randomUUID();
    const segB = crypto.randomUUID();
    const initial = await store.saveSegments(owner, room.id, [
      {
        id: segA,
        offset_ms: 1000,
        english: "First part of sentence",
        chinese: "",
        translation_group: [],
      },
      {
        id: segB,
        offset_ms: 2000,
        english: "second part of sentence.",
        chinese: "",
        translation_group: [],
      },
    ]);
    assert.deepEqual(initial, { saved: 2, segments_revision: 1 });

    // Manually edit A.chinese to "Manual" (segments_revision -> 2, manually_edited = 1).
    const editedA = await store.updateSegment(owner, room.id, segA, {
      english: "First part of sentence",
      chinese: "Manual",
      expected_segments_revision: 1,
    });
    assert.equal(editedA.segments_revision, 2);
    assert.equal(editedA.segment.manually_edited, true);

    // Replay an older grouped POST with A.chinese="Stale", translation_group=[A, B], plus B.
    await assert.rejects(
      () =>
        store.saveSegments(owner, room.id, [
          {
            id: segA,
            offset_ms: 1000,
            english: "First part of sentence",
            chinese: "Stale",
            translation_group: [segA, segB],
          },
          {
            id: segB,
            offset_ms: 2000,
            english: "second part of sentence.",
            chinese: "",
            translation_group: [],
          },
        ]),
      (err) => err?.status === 409,
    );

    const afterReplay = await store.readClassroom(owner, room.id);
    assert.equal(afterReplay.classroom.segments_revision, 2);
    const rowA = afterReplay.segments.find((s) => s.id === segA);
    const rowB = afterReplay.segments.find((s) => s.id === segB);
    assert.equal(rowA?.chinese, "Manual");
    assert.equal(rowA?.manually_edited, true);
    assert.deepEqual(rowA?.translation_group ?? [], []);
    assert.equal(rowB?.chinese, "");
    assert.deepEqual(rowB?.translation_group ?? [], []);

    // Verify FTS stays consistent: "Manual" matches, "Stale" does not.
    const manualHits = await store.managedClassrooms(
      owner,
      false,
      "Manual",
      0,
      "transcript",
    );
    assert.equal(manualHits.classrooms.length, 1);
    const staleHits = await store.managedClassrooms(
      owner,
      false,
      "Stale",
      0,
      "transcript",
    );
    assert.equal(staleHits.classrooms.length, 0);

    // Also verify when follower D (not anchor C) is manually edited.
    const segC = crypto.randomUUID();
    const segD = crypto.randomUUID();
    const saveCD = await store.saveSegments(owner, room.id, [
      {
        id: segC,
        offset_ms: 3000,
        english: "Third segment",
        chinese: "",
        translation_group: [],
      },
      {
        id: segD,
        offset_ms: 4000,
        english: "fourth segment.",
        chinese: "",
        translation_group: [],
      },
    ]);
    assert.deepEqual(saveCD, { saved: 2, segments_revision: 3 });

    const editedD = await store.updateSegment(owner, room.id, segD, {
      english: "fourth segment.",
      chinese: "ManualFollower",
      expected_segments_revision: 3,
    });
    assert.equal(editedD.segments_revision, 4);

    await assert.rejects(
      () =>
        store.saveSegments(owner, room.id, [
          {
            id: segC,
            offset_ms: 3000,
            english: "Third segment",
            chinese: "StaleGroupCD",
            translation_group: [segC, segD],
          },
          {
            id: segD,
            offset_ms: 4000,
            english: "fourth segment.",
            chinese: "",
            translation_group: [],
          },
        ]),
      (err) => err?.status === 409,
    );

    const afterFollowerReplay = await store.readClassroom(owner, room.id);
    assert.equal(afterFollowerReplay.classroom.segments_revision, 4);
    assert.equal(
      afterFollowerReplay.segments.find((s) => s.id === segC)?.chinese,
      "",
    );
    assert.equal(
      afterFollowerReplay.segments.find((s) => s.id === segD)?.chinese,
      "ManualFollower",
    );
    const staleGroupHits = await store.managedClassrooms(
      owner,
      false,
      "StaleGroupCD",
      0,
      "transcript",
    );
    assert.equal(staleGroupHits.classrooms.length, 0);
  } finally {
    sqlite.close();
  }
});

test("saveSegments distinguishes explicit_retry after clearing a manual translation from stale background writes", async () => {
  const sqlite = await createMigratedDb();
  try {
    const owner = "explicit-retry-owner";
    const room = await store.createClassroom(owner, "Explicit Retry After Clear");

    const segId = crypto.randomUUID();
    const initial = await store.saveSegments(owner, room.id, [
      {
        id: segId,
        offset_ms: 1000,
        english: "Gradient descent minimizes loss.",
        chinese: "初始译文。",
        translation_group: [],
      },
    ]);
    assert.deepEqual(initial, { saved: 1, segments_revision: 1 });

    // User clears the Chinese translation manually -> chinese="" and manually_edited=1.
    const cleared = await store.updateSegment(owner, room.id, segId, {
      english: "Gradient descent minimizes loss.",
      chinese: "",
      expected_segments_revision: 1,
    });
    assert.equal(cleared.segments_revision, 2);
    assert.equal(cleared.segment.chinese, "");
    assert.equal(cleared.segment.manually_edited, true);

    // 1. Stale background write (explicit_retry omitted) must NOT write and must report saved=0.
    const staleRes = await store.saveSegments(owner, room.id, [
      {
        id: segId,
        offset_ms: 1000,
        english: "Gradient descent minimizes loss.",
        chinese: "StaleBackgroundDraft",
        translation_group: [],
      },
    ]);
    assert.deepEqual(staleRes, { saved: 0, segments_revision: 2 });
    const afterStale = await store.readClassroom(owner, room.id);
    assert.equal(afterStale.segments[0]?.chinese, "");
    const staleSearch = await store.managedClassrooms(
      owner,
      false,
      "StaleBackgroundDraft",
      0,
      "transcript",
    );
    assert.equal(staleSearch.classrooms.length, 0);

    // 2. Intentional fresh translation (explicit_retry: true) persists and indexes cleanly.
    const retryRes = await store.saveSegments(owner, room.id, [
      {
        id: segId,
        offset_ms: 1000,
        english: "Gradient descent minimizes loss.",
        chinese: "FreshRetryTranslation",
        translation_group: [],
        explicit_retry: true,
      },
    ]);
    assert.deepEqual(retryRes, { saved: 1, segments_revision: 3 });
    const afterRetry = await store.readClassroom(owner, room.id);
    assert.equal(afterRetry.segments[0]?.chinese, "FreshRetryTranslation");
    const freshSearch = await store.managedClassrooms(
      owner,
      false,
      "FreshRetryTranslation",
      0,
      "transcript",
    );
    assert.equal(freshSearch.classrooms.length, 1);

    // 3. A subsequent explicit_retry cannot overwrite non-empty text if the row already has text.
    const lateRetryRes = await store.saveSegments(owner, room.id, [
      {
        id: segId,
        offset_ms: 1000,
        english: "Gradient descent minimizes loss.",
        chinese: "SecondOverwriteAttempt",
        translation_group: [],
        explicit_retry: true,
      },
    ]);
    assert.deepEqual(lateRetryRes, { saved: 0, segments_revision: 3 });
    const afterLateRetry = await store.readClassroom(owner, room.id);
    assert.equal(afterLateRetry.segments[0]?.chinese, "FreshRetryTranslation");
  } finally {
    sqlite.close();
  }
});

test("saveSegments explicit_retry compares English snapshot atomically in regular and mixed batches with consistent FTS", async () => {
  const sqlite = await createMigratedDb();
  try {
    const owner = "explicit-retry-snapshot-owner";
    const room = await store.createClassroom(
      owner,
      "Explicit Retry English Snapshot",
    );

    const segA = crypto.randomUUID();
    const initial = await store.saveSegments(owner, room.id, [
      {
        id: segA,
        offset_ms: 1000,
        english: "First",
        chinese: "",
        translation_group: [],
      },
    ]);
    assert.deepEqual(initial, { saved: 1, segments_revision: 1 });

    // Edit A's English to "First new" and keep Chinese cleared -> manually_edited=1, rev=2.
    const edited = await store.updateSegment(owner, room.id, segA, {
      english: "First new",
      chinese: "",
      expected_segments_revision: 1,
    });
    assert.equal(edited.segments_revision, 2);
    assert.equal(edited.segment.english, "First new");
    assert.equal(edited.segment.chinese, "");
    assert.equal(edited.segment.manually_edited, true);

    // 1. Regular batch: mismatched English snapshot must be skipped (saved=0, rev=2) and FTS stays consistent.
    const staleRegular = await store.saveSegments(owner, room.id, [
      {
        id: segA,
        offset_ms: 1000,
        english: "First",
        chinese: "Stale Draft",
        translation_group: [],
        explicit_retry: true,
      },
    ]);
    assert.deepEqual(staleRegular, { saved: 0, segments_revision: 2 });
    const afterStaleRegular = await store.readClassroom(owner, room.id);
    assert.equal(afterStaleRegular.segments[0]?.english, "First new");
    assert.equal(afterStaleRegular.segments[0]?.chinese, "");
    assert.equal(
      (
        await store.managedClassrooms(
          owner,
          false,
          "Stale Draft",
          0,
          "transcript",
        )
      ).classrooms.length,
      0,
    );
    assert.equal(
      (
        await store.managedClassrooms(
          owner,
          false,
          "First new",
          0,
          "transcript",
        )
      ).classrooms.length,
      1,
    );

    // 2. Mixed batch: mismatched explicit_retry on A alongside a valid new grouped pair [B, C]
    //    must skip A (saved=2 for B & C only) while persisting [B, C] and keeping FTS consistent.
    const segB = crypto.randomUUID();
    const segC = crypto.randomUUID();
    const staleMixed = await store.saveSegments(owner, room.id, [
      {
        id: segA,
        offset_ms: 1000,
        english: "First",
        chinese: "Stale Mixed Draft",
        translation_group: [],
        explicit_retry: true,
      },
      {
        id: segB,
        offset_ms: 2000,
        english: "Second part one",
        chinese: "第二组合译文",
        translation_group: [segB, segC],
      },
      {
        id: segC,
        offset_ms: 3000,
        english: "second part two",
        chinese: "",
        translation_group: [],
      },
    ]);
    assert.deepEqual(staleMixed, { saved: 2, segments_revision: 3 });
    const afterStaleMixed = await store.readClassroom(owner, room.id);
    const rowA1 = afterStaleMixed.segments.find((s) => s.id === segA);
    assert.equal(rowA1?.english, "First new");
    assert.equal(rowA1?.chinese, "");
    assert.equal(
      (
        await store.managedClassrooms(
          owner,
          false,
          "Stale Mixed Draft",
          0,
          "transcript",
        )
      ).classrooms.length,
      0,
    );
    assert.equal(
      (
        await store.managedClassrooms(
          owner,
          false,
          "第二组合译文",
          0,
          "transcript",
        )
      ).classrooms.length,
      1,
    );

    // 3. Mixed batch: matching English snapshot ("First new") on A alongside new grouped pair [D, E]
    //    must persist A and [D, E] (saved=3) and index the fresh translation in FTS.
    const segD = crypto.randomUUID();
    const segE = crypto.randomUUID();
    const matchedMixed = await store.saveSegments(owner, room.id, [
      {
        id: segA,
        offset_ms: 1000,
        english: "First new",
        chinese: "Matched Mixed Translation",
        translation_group: [],
        explicit_retry: true,
      },
      {
        id: segD,
        offset_ms: 4000,
        english: "Third part one",
        chinese: "第三组合译文",
        translation_group: [segD, segE],
      },
      {
        id: segE,
        offset_ms: 5000,
        english: "third part two",
        chinese: "",
        translation_group: [],
      },
    ]);
    assert.deepEqual(matchedMixed, { saved: 3, segments_revision: 4 });
    const afterMatchedMixed = await store.readClassroom(owner, room.id);
    const rowA2 = afterMatchedMixed.segments.find((s) => s.id === segA);
    assert.equal(rowA2?.english, "First new");
    assert.equal(rowA2?.chinese, "Matched Mixed Translation");
    assert.equal(
      (
        await store.managedClassrooms(
          owner,
          false,
          "Matched Mixed Translation",
          0,
          "transcript",
        )
      ).classrooms.length,
      1,
    );

    // 4. Regular batch: edit A again to "First newer" with empty Chinese, then matching explicit_retry succeeds.
    const editedAgain = await store.updateSegment(owner, room.id, segA, {
      english: "First newer",
      chinese: "",
      expected_segments_revision: 4,
    });
    assert.equal(editedAgain.segments_revision, 5);
    const matchedRegular = await store.saveSegments(owner, room.id, [
      {
        id: segA,
        offset_ms: 1000,
        english: "First newer",
        chinese: "Matched Regular Translation",
        translation_group: [],
        explicit_retry: true,
      },
    ]);
    assert.deepEqual(matchedRegular, { saved: 1, segments_revision: 6 });
    const afterMatchedRegular = await store.readClassroom(owner, room.id);
    const rowA3 = afterMatchedRegular.segments.find((s) => s.id === segA);
    assert.equal(rowA3?.english, "First newer");
    assert.equal(rowA3?.chinese, "Matched Regular Translation");
    assert.equal(
      (
        await store.managedClassrooms(
          owner,
          false,
          "Matched Regular Translation",
          0,
          "transcript",
        )
      ).classrooms.length,
      1,
    );
  } finally {
    sqlite.close();
  }
});

test("Case 2C: refineTranslations rejects English mismatch with HTTP 409 in both JS pre-check and SQLite permitted CTE without overwriting chinese", async () => {
  let injectRace = false;
  let injectedRace = false;
  let raceSegId = "";
  let sqlite;
  sqlite = await createMigratedDb(undefined, () => {
    if (injectRace && !injectedRace) {
      injectedRace = true;
      sqlite
        .prepare("UPDATE segments SET english=? WHERE id=?")
        .run("Never administer the drug.", raceSegId);
    }
  });
  try {
    const owner = "english-guard-owner";
    const room = await store.createClassroom(owner, "English Guard Lecture");
    const segId = crypto.randomUUID();
    raceSegId = segId;
    await store.saveSegments(owner, room.id, [
      {
        id: segId,
        offset_ms: 0,
        english: "Do administer the drug.",
        chinese: "初译：应该给药。",
        translation_group: [],
      },
    ]);

    // 1. JS pre-check: edit English in D1 (keeping Chinese unchanged), then attempt stale refine.
    await store.updateSegment(owner, room.id, segId, {
      english: "Do not administer the drug.",
      chinese: "初译：应该给药。",
    });
    const revBefore = sqlite
      .prepare("SELECT segments_revision FROM classrooms WHERE id=?")
      .get(room.id).segments_revision;

    await assert.rejects(
      store.refineTranslations(
        owner,
        room.id,
        [
          {
            id: segId,
            english: "Do administer the drug.",
            chinese: "初译：应该给药。",
            translation_group: [],
          },
        ],
        [{ ids: [segId], translation: "过时润色：务必给药。" }],
      ),
      (err) => err?.status === 409,
    );

    const afterPreCheck = sqlite
      .prepare("SELECT english, chinese FROM segments WHERE id=?")
      .get(segId);
    assert.equal(afterPreCheck.english, "Do not administer the drug.");
    assert.equal(afterPreCheck.chinese, "初译：应该给药。");
    assert.equal(
      sqlite
        .prepare("SELECT segments_revision FROM classrooms WHERE id=?")
        .get(room.id).segments_revision,
      revBefore,
    );

    // 2. SQLite permitted CTE race: mutate s.english after JS pre-check SELECT, right before d1.batch() UPDATE.
    injectRace = true;
    try {
      await assert.rejects(
        store.refineTranslations(
          owner,
          room.id,
          [
            {
              id: segId,
              english: "Do not administer the drug.",
              chinese: "初译：应该给药。",
              translation_group: [],
            },
          ],
          [{ ids: [segId], translation: "并发过时润色：不要给药。" }],
        ),
        (err) => err?.status === 409,
      );
    } finally {
      injectRace = false;
    }

    assert.equal(injectedRace, true);
    const afterCteRace = sqlite
      .prepare("SELECT english, chinese FROM segments WHERE id=?")
      .get(segId);
    assert.equal(afterCteRace.english, "Never administer the drug.");
    assert.equal(afterCteRace.chinese, "初译：应该给药。");
    assert.equal(
      sqlite
        .prepare("SELECT segments_revision FROM classrooms WHERE id=?")
        .get(room.id).segments_revision,
      revBefore,
    );
  } finally {
    sqlite.close();
  }
});

test("refineTranslations rejects with 409 when English-only updateSegment commits between SELECT and write batch, keeping classroom_search_fts synced on latest English", async () => {
  const sqlite = await createMigratedDb();
  const baseAdapter = activeDb;
  try {
    const owner = "owner-verify-bug2";
    const room = await store.createClassroom(owner, "Quantum Physics");
    const seg1 = crypto.randomUUID();
    const seg2 = crypto.randomUUID();
    await store.saveSegments(owner, room.id, [
      {
        id: seg1,
        offset_ms: 1000,
        english: "Classical mechanics applies here.",
        chinese: "经典力学适用于此。",
        translation_group: [seg1],
      },
      {
        id: seg2,
        offset_ms: 2000,
        english: "Second sentence stays stable.",
        chinese: "第二句保持稳定。",
        translation_group: [],
      },
    ]);

    // Case 1: Same translation_group ([seg1] -> [seg1]) — English-only edit commits
    // right between refineTranslations's initial SELECT and its write batch.
    let intercepted = false;
    activeDb = {
      prepare: baseAdapter.prepare.bind(baseAdapter),
      async batch(stmts) {
        if (
          !intercepted &&
          stmts.some((s) => /\bUPDATE\s+segments\s+SET/i.test(s._sql))
        ) {
          intercepted = true;
          activeDb = baseAdapter;
          const editRes = await store.updateSegment(owner, room.id, seg1, {
            english: "Quantum mechanics applies here.",
            chinese: "经典力学适用于此。",
          });
          assert.equal(editRes.segment.english, "Quantum mechanics applies here.");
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
              id: seg1,
              english: "Classical mechanics applies here.",
              chinese: "经典力学适用于此。",
              translation_group: [seg1],
            },
          ],
          [{ ids: [seg1], translation: "精修后的过期译文。" }],
        ),
      (err) => err?.status === 409,
    );
    assert.equal(intercepted, true, "Expected concurrent updateSegment to run before refine batch");

    const afterSingle = await store.readClassroom(owner, room.id);
    const row1 = afterSingle.segments.find((s) => s.id === seg1);
    assert.equal(row1.english, "Quantum mechanics applies here.");
    assert.equal(row1.chinese, "经典力学适用于此。");
    assert.equal(
      (await store.managedClassrooms(owner, false, "Quantum", 0, "transcript")).total,
      1,
      "classroom_search_fts must match edited English term Quantum",
    );
    assert.equal(
      (await store.managedClassrooms(owner, false, "Classical", 0, "transcript")).total,
      0,
      "classroom_search_fts must not match stale English term Classical",
    );

    // Case 2: Non-overlapping English edit on seg1 while refineTranslations commits on seg2
    // must BOTH succeed without false conflicts.
    const seg3 = crypto.randomUUID();
    await store.saveSegments(owner, room.id, [
      {
        id: seg3,
        offset_ms: 3000,
        english: "Third sentence completes the thought.",
        chinese: "第三句补全意思。",
        translation_group: [],
      },
    ]);
    let nonOverlapIntercepted = false;
    activeDb = {
      prepare: baseAdapter.prepare.bind(baseAdapter),
      async batch(stmts) {
        if (
          !nonOverlapIntercepted &&
          stmts.some((s) => /\bUPDATE\s+segments\s+SET/i.test(s._sql))
        ) {
          nonOverlapIntercepted = true;
          activeDb = baseAdapter;
          await store.updateSegment(owner, room.id, seg1, {
            english: "Relativistic quantum mechanics applies here.",
            chinese: "经典力学适用于此。",
          });
        }
        return baseAdapter.batch(stmts);
      },
    };
    const nonOverlapRes = await store.refineTranslations(
      owner,
      room.id,
      [
        {
          id: seg2,
          english: "Second sentence stays stable.",
          chinese: "第二句保持稳定。",
          translation_group: [],
        },
        {
          id: seg3,
          english: "Third sentence completes the thought.",
          chinese: "第三句补全意思。",
          translation_group: [],
        },
      ],
      [{ ids: [seg2, seg3], translation: "第二和第三句合并精修。" }],
    );
    assert.equal(nonOverlapIntercepted, true);
    assert.equal(nonOverlapRes.saved, 2);
    assert.equal(
      (await store.managedClassrooms(owner, false, "Relativistic", 0, "transcript")).total,
      1,
    );
    assert.equal(
      (await store.managedClassrooms(owner, false, "合并精修", 0, "transcript")).total,
      1,
    );
  } finally {
    activeDb = baseAdapter;
    sqlite.close();
  }
});

test("dissolving a merged group retires follower IDs and rejects delayed replays without duplicating transcript or FTS5 results", async () => {
  const sqlite = await createMigratedDb();
  const baseAdapter = activeDb;
  try {
    const owner = "owner-dissolve-replay";
    const room = await store.createClassroom(owner, "Dissolve Replay Guard");
    const segA = crypto.randomUUID();
    const segB = crypto.randomUUID();
    const segC = crypto.randomUUID();

    // Group "Alpha" (A) and "Bravo" (B)
    await store.saveSegments(owner, room.id, [
      {
        id: segA,
        offset_ms: 1000,
        english: "Alpha",
        chinese: "阿尔法布拉沃",
        translation_group: [segA, segB],
      },
      {
        id: segB,
        offset_ms: 2000,
        english: "Bravo",
        chinese: "",
        translation_group: [],
      },
    ]);

    // Clear translation on A -> A gets "Alpha Bravo", B is deleted and retired
    const dissolved = await store.updateSegment(owner, room.id, segA, {
      english: "Alpha Bravo",
      chinese: "   ",
    });
    assert.equal(dissolved.segment.english, "Alpha Bravo");
    assert.equal(dissolved.segment.chinese, "");
    assert.deepEqual(dissolved.segment.translation_group, []);
    assert.deepEqual(dissolved.cleared_segment_ids, [segB]);

    const retiredRow = sqlite
      .prepare(
        "SELECT id, classroom_id, owner, anchor_id FROM retired_segments WHERE id=?",
      )
      .get(segB);
    assert.deepEqual({ ...retiredRow }, {
      id: segB,
      classroom_id: room.id,
      owner,
      anchor_id: segA,
    });

    const afterDissolve = await store.readClassroom(owner, room.id);
    assert.deepEqual(
      afterDissolve.segments.map((s) => ({
        id: s.id,
        english: s.english,
        chinese: s.chinese,
        translation_group: s.translation_group,
      })),
      [{ id: segA, english: "Alpha Bravo", chinese: "", translation_group: [] }],
    );
    assert.deepEqual(afterDissolve.retired_segment_ids, [segB]);
    const revAfterDissolve = afterDissolve.classroom.segments_revision;

    // 1. Stale ungrouped POST of original B from another client is rejected with 409
    await assert.rejects(
      () =>
        store.saveSegments(owner, room.id, [
          {
            id: segB,
            offset_ms: 2000,
            english: "Bravo",
            chinese: "",
            translation_group: [],
          },
        ]),
      (err) => err?.status === 409,
    );

    // 2. Mixed batch [B, C] is rejected atomically (neither B nor C inserted, revision unchanged)
    await assert.rejects(
      () =>
        store.saveSegments(owner, room.id, [
          {
            id: segB,
            offset_ms: 2000,
            english: "Bravo",
            chinese: "布拉沃",
            translation_group: [],
          },
          {
            id: segC,
            offset_ms: 3000,
            english: "Charlie",
            chinese: "查理",
            translation_group: [],
          },
        ]),
      (err) => err?.status === 409,
    );

    // 3. Stale grouped POST of [A (group [A, B]), B] is rejected with 409
    await assert.rejects(
      () =>
        store.saveSegments(owner, room.id, [
          {
            id: segA,
            offset_ms: 1000,
            english: "Alpha",
            chinese: "过期合并译文",
            translation_group: [segA, segB],
          },
          {
            id: segB,
            offset_ms: 2000,
            english: "Bravo",
            chinese: "",
            translation_group: [],
          },
        ]),
      (err) => err?.status === 409,
    );

    // Verify transcript, revision, and FTS5 are completely untouched
    const afterReplays = await store.readClassroom(owner, room.id);
    assert.equal(afterReplays.classroom.segments_revision, revAfterDissolve);
    assert.deepEqual(
      afterReplays.segments.map((s) => s.id),
      [segA],
    );
    const ftsBravo = sqlite
      .prepare(
        "SELECT source_id, content FROM classroom_search_fts WHERE owner=? AND classroom_id=? AND source_type='english' AND classroom_search_fts MATCH ?",
      )
      .all(owner, room.id, '"Bravo"');
    assert.deepEqual(
      ftsBravo.map((r) => ({ ...r })),
      [{ source_id: segA, content: "Alpha Bravo" }],
    );

    // 4. Stale ungrouped replay of original A (pre-dissolution English "Alpha") does NOT overwrite A's Chinese
    await store.saveSegments(owner, room.id, [
      {
        id: segA,
        offset_ms: 1000,
        english: "Alpha",
        chinese: "过期甲译文",
        translation_group: [],
      },
    ]);
    const afterStaleA = (await store.readClassroom(owner, room.id)).segments[0];
    assert.equal(afterStaleA.english, "Alpha Bravo");
    assert.equal(afterStaleA.chinese, "");

    // 5. Valid explicit_retry draft recovery for dissolved A ("Alpha Bravo") and new segment C both succeed
    await store.saveSegments(owner, room.id, [
      {
        id: segA,
        offset_ms: 1000,
        english: "Alpha Bravo",
        chinese: "重译阿尔法布拉沃",
        translation_group: [],
        explicit_retry: true,
      },
      {
        id: segC,
        offset_ms: 3000,
        english: "Charlie",
        chinese: "查理",
        translation_group: [],
      },
    ]);
    const finalRead = await store.readClassroom(owner, room.id);
    assert.deepEqual(
      finalRead.segments.map((s) => ({
        id: s.id,
        english: s.english,
        chinese: s.chinese,
      })),
      [
        { id: segA, english: "Alpha Bravo", chinese: "重译阿尔法布拉沃" },
        { id: segC, english: "Charlie", chinese: "查理" },
      ],
    );
    const searchBravo = await store.managedClassrooms(
      owner,
      false,
      "Bravo",
      0,
      "transcript",
    );
    assert.equal(searchBravo.total, 1);
    assert.equal(searchBravo.classrooms[0].match_count, 1);

    // 6. Atomic race: updateSegment dissolves [D, E] between grouped saveSegments pre-check and write batch
    const segD = crypto.randomUUID();
    const segE = crypto.randomUUID();
    await store.saveSegments(owner, room.id, [
      {
        id: segD,
        offset_ms: 4000,
        english: "Delta",
        chinese: "德尔塔伊普西隆",
        translation_group: [segD, segE],
      },
      {
        id: segE,
        offset_ms: 5000,
        english: "Echo",
        chinese: "",
        translation_group: [],
      },
    ]);
    let raceTriggered = false;
    activeDb = {
      prepare: baseAdapter.prepare.bind(baseAdapter),
      async batch(stmts) {
        if (
          !raceTriggered &&
          stmts.some((s) => /\bINSERT\s+INTO\s+segments\b/i.test(s._sql))
        ) {
          raceTriggered = true;
          activeDb = baseAdapter;
          await store.updateSegment(owner, room.id, segD, {
            english: "Delta Echo",
            chinese: "",
          });
        }
        return baseAdapter.batch(stmts);
      },
    };
    await assert.rejects(
      () =>
        store.saveSegments(owner, room.id, [
          {
            id: segD,
            offset_ms: 4000,
            english: "Delta",
            chinese: "德尔塔伊普西隆",
            translation_group: [segD, segE],
          },
          {
            id: segE,
            offset_ms: 5000,
            english: "Echo",
            chinese: "",
            translation_group: [],
          },
        ]),
      (err) => err?.status === 409,
    );
    assert.equal(raceTriggered, true);
    const segIdsAfterRace = (await store.readClassroom(owner, room.id)).segments.map(
      (s) => s.id,
    );
    assert.equal(segIdsAfterRace.includes(segE), false);
    assert.equal(segIdsAfterRace.includes(segD), true);
  } finally {
    activeDb = baseAdapter;
    sqlite.close();
  }
});

test("0009 legacy DB without retired_segments keeps ordinary reads/writes working but rejects multi-member group dissolution without modifying rows, revision, or FTS", async () => {
  const files = await migrationFiles();
  const upTo0009 = files.filter((f) => f.name < "0010_");
  assert.ok(
    upTo0009.some((f) => f.name.startsWith("0009_")),
    "Expected 0009 migration file",
  );

  const sqlite = new DatabaseSync(":memory:");
  for (const file of upTo0009) await execMigration(sqlite, file.fullPath);
  const prevDb = activeDb;
  activeDb = createD1Adapter(sqlite);
  try {
    const retiredTable = sqlite
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='retired_segments'",
      )
      .get();
    assert.equal(retiredTable, undefined);

    const owner = "owner-legacy-0009";
    const room = await store.createClassroom(owner, "Legacy 0009 Classroom");
    const segA = crypto.randomUUID();
    const segB = crypto.randomUUID();

    // Ordinary legacy ungrouped write works
    await store.saveSegments(owner, room.id, [
      {
        id: segA,
        offset_ms: 1000,
        english: "Alpha",
        chinese: "阿尔法",
        translation_group: [],
      },
      {
        id: segB,
        offset_ms: 2000,
        english: "Bravo",
        chinese: "布拉沃",
        translation_group: [],
      },
    ]);

    // Ordinary legacy grouped write works
    await store.saveSegments(owner, room.id, [
      {
        id: segA,
        offset_ms: 1000,
        english: "Alpha",
        chinese: "阿尔法布拉沃",
        translation_group: [segA, segB],
      },
      {
        id: segB,
        offset_ms: 2000,
        english: "Bravo",
        chinese: "",
        translation_group: [],
      },
    ]);

    // Ordinary legacy non-dissolving edit on merged group works
    const edited = await store.updateSegment(owner, room.id, segA, {
      english: "Alpha Bravo",
      chinese: "阿尔法与布拉沃",
    });
    assert.deepEqual(edited.segment.translation_group, [segA, segB]);

    // Ordinary legacy readClassroom works
    const before = await store.readClassroom(owner, room.id);
    assert.deepEqual(before.retired_segment_ids ?? [], []);
    assert.equal(before.segments.length, 2);
    const revBefore = before.classroom.segments_revision;
    const rowsBefore = sqlite
      .prepare(
        "SELECT id, seq, english, chinese, translation_group, translation_anchor_id FROM segments WHERE classroom_id=? ORDER BY seq",
      )
      .all(room.id);
    const ftsBefore = sqlite
      .prepare(
        "SELECT k.source_type, k.source_id, f.content FROM classroom_search_fts_keys k JOIN classroom_search_fts f ON f.rowid=k.doc_id WHERE k.classroom_id=? ORDER BY k.doc_id",
      )
      .all(room.id);

    // Clearing translation (empty or whitespace-only) on multi-member group must be rejected
    // without modifying segments, segments_revision, or FTS when retired_segments is missing.
    for (const emptyChinese of ["", "   "]) {
      await assert.rejects(
        () =>
          store.updateSegment(owner, room.id, segA, {
            english: "Alpha Bravo",
            chinese: emptyChinese,
            expected_segments_revision: revBefore,
          }),
        (err) => err?.status === 503,
      );
    }

    const revAfter = sqlite
      .prepare("SELECT segments_revision FROM classrooms WHERE id=?")
      .get(room.id).segments_revision;
    assert.equal(revAfter, revBefore);

    const rowsAfter = sqlite
      .prepare(
        "SELECT id, seq, english, chinese, translation_group, translation_anchor_id FROM segments WHERE classroom_id=? ORDER BY seq",
      )
      .all(room.id);
    assert.deepEqual(rowsAfter, rowsBefore);

    const ftsAfter = sqlite
      .prepare(
        "SELECT k.source_type, k.source_id, f.content FROM classroom_search_fts_keys k JOIN classroom_search_fts f ON f.rowid=k.doc_id WHERE k.classroom_id=? ORDER BY k.doc_id",
      )
      .all(room.id);
    assert.deepEqual(ftsAfter, ftsBefore);

    // Stale replay of B after rejected dissolution must not duplicate Bravo in transcript or FTS
    await store.saveSegments(owner, room.id, [
      {
        id: segB,
        offset_ms: 2000,
        english: "Bravo",
        chinese: "布拉沃",
        translation_group: [],
      },
    ]);
    const afterReplay = await store.readClassroom(owner, room.id);
    assert.equal(afterReplay.segments.length, 2);
    const searchBravo = await store.managedClassrooms(
      owner,
      false,
      "Bravo",
      0,
      "transcript",
    );
    assert.equal(searchBravo.total, 1);
    assert.equal(searchBravo.classrooms[0].match_count, 1);
  } finally {
    activeDb = prevDb;
    sqlite.close();
  }
});

test("Drizzle migration 0015 creates folders table, adds folder_id/tags to classrooms, and enforces ON DELETE SET NULL", async () => {
  const files = await migrationFiles();
  const pre0015 = files.filter((f) => f.name < "0015_");
  const mig0015 = files.find((f) => f.name.startsWith("0015_"));
  assert.ok(mig0015, "Expected 0015 migration file");

  const sqlite = new DatabaseSync(":memory:");
  for (const file of pre0015) await execMigration(sqlite, file.fullPath);

  const owner = "owner-mig-15";
  const existingId = crypto.randomUUID();
  const now = new Date().toISOString();
  sqlite
    .prepare(
      "INSERT INTO classrooms(id,owner,title,created_at) VALUES (?,?,?,?)",
    )
    .run(existingId, owner, "Pre-0015 Lecture", now);

  await execMigration(sqlite, mig0015.fullPath);

  // Existing classroom loads with NULL folder_id and default '[]' tags
  const existingRow = sqlite
    .prepare("SELECT id, folder_id, tags FROM classrooms WHERE id=?")
    .get(existingId);
  assert.equal(existingRow.folder_id, null);
  assert.equal(existingRow.tags, "[]");

  // Verify index on (owner, folder_id, created_at) exists
  const indexes = sqlite
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='classrooms'",
    )
    .all()
    .map((r) => r.name);
  assert.ok(indexes.includes("idx_classrooms_owner_folder_created"));

  // Verify ON DELETE SET NULL with foreign keys enabled
  sqlite.exec("PRAGMA foreign_keys = ON");
  const folderId = crypto.randomUUID();
  sqlite
    .prepare(
      "INSERT INTO folders(id,owner,name,created_at,updated_at) VALUES (?,?,?,?,?)",
    )
    .run(folderId, owner, "CS 229", now, now);
  sqlite
    .prepare("UPDATE classrooms SET folder_id=? WHERE id=?")
    .run(folderId, existingId);
  sqlite.prepare("DELETE FROM folders WHERE id=?").run(folderId);

  const afterDelete = sqlite
    .prepare("SELECT id, folder_id FROM classrooms WHERE id=?")
    .get(existingId);
  assert.equal(afterDelete.id, existingId);
  assert.equal(afterDelete.folder_id, null);

  sqlite.close();
});

test("Course folders CRUD, owner isolation, active counts, and orphaned lectures moving to unfiled", async () => {
  const prevDb = activeDb;
  const sqlite = await createMigratedDb();
  try {
    const ownerA = "owner-folder-a";
    const ownerB = "owner-folder-b";

    const f1 = await store.createFolder(ownerA, "  CS 229   Machine Learning ");
    assert.equal(f1.name, "CS 229 Machine Learning");
    assert.equal(f1.classroom_count, 0);

    // Duplicate name for same owner -> 409
    await assert.rejects(
      () => store.createFolder(ownerA, "CS 229 Machine Learning"),
      (err) => err?.status === 409,
    );

    // Same name for a different owner is allowed
    const fOther = await store.createFolder(ownerB, "CS 229 Machine Learning");
    assert.equal(fOther.name, "CS 229 Machine Learning");

    // Cross-owner folder assignment is rejected with 404
    await assert.rejects(
      () =>
        store.createClassroom(ownerA, "Lecture 1", { folder_id: fOther.id }),
      (err) => err?.status === 404,
    );

    const c1 = await store.createClassroom(ownerA, "Linear Regression", {
      folder_id: f1.id,
      tags: ["midterm", " #Week-1 ", "MIDTERM", "  "],
    });
    assert.equal(c1.folder_id, f1.id);
    assert.equal(c1.folder_name, "CS 229 Machine Learning");
    assert.deepEqual(c1.tags, ["midterm", "Week-1"]);

    const c2 = await store.createClassroom(ownerA, "Trashed Lecture", {
      folder_id: f1.id,
      tags: ["midterm"],
    });
    await store.deleteClassroom(ownerA, c2.id, c2.revision);

    const cUnfiled = await store.createClassroom(ownerA, "Orientation");
    assert.equal(cUnfiled.folder_id, null);
    assert.equal(cUnfiled.folder_name, null);
    assert.deepEqual(cUnfiled.tags, []);

    // Active counts exclude trashed lectures
    const listed = await store.listFolders(ownerA);
    assert.equal(listed.folders.length, 1);
    assert.equal(listed.folders[0].classroom_count, 1);
    assert.equal(listed.unfiled_count, 1);

    // Rename folder updates folder_name automatically on lectures
    const renamedFolder = await store.renameFolder(
      ownerA,
      f1.id,
      "CS 229 Fall",
    );
    assert.equal(renamedFolder.name, "CS 229 Fall");
    assert.equal(renamedFolder.classroom_count, 1);
    const liveList = await store.listClassrooms(ownerA);
    const liveC1 = liveList.find((x) => x.id === c1.id);
    assert.equal(liveC1.folder_name, "CS 229 Fall");
    assert.deepEqual(liveC1.tags, ["midterm", "Week-1"]);

    // Cross-owner rename/delete rejected
    await assert.rejects(
      () => store.renameFolder(ownerB, f1.id, "Hijacked"),
      (err) => err?.status === 404,
    );
    await assert.rejects(
      () => store.deleteFolder(ownerB, f1.id),
      (err) => err?.status === 404,
    );

    // Deleting folder moves lectures to unfiled without deleting them
    const deleted = await store.deleteFolder(ownerA, f1.id);
    assert.deepEqual(deleted, { deleted: true, id: f1.id });
    const afterDeleteC1 = await store.classroom(ownerA, c1.id);
    assert.equal(afterDeleteC1.folder_id, null);
    assert.equal(afterDeleteC1.folder_name, null);
    assert.deepEqual(afterDeleteC1.tags, ["midterm", "Week-1"]);

    const listedAfter = await store.listFolders(ownerA);
    assert.equal(listedAfter.folders.length, 0);
    assert.equal(listedAfter.unfiled_count, 2);
  } finally {
    activeDb = prevDb;
    sqlite.close();
  }
});

test("managedClassrooms combines folderId (including unfiled), tag, view, scope, and FTS/LIKE search with bounded tag sanitization", async () => {
  const prevDb = activeDb;
  const sqlite = await createMigratedDb();
  try {
    const owner = "owner-filter-1";
    const fMl = await store.createFolder(owner, "Machine Learning");
    const fAlgo = await store.createFolder(owner, "Algorithms");

    const c1 = await store.createClassroom(owner, "Gradient Descent Basics", {
      folder_id: fMl.id,
      tags: ["midterm", "optimization"],
    });
    const c2 = await store.createClassroom(owner, "Support Vector Machines", {
      folder_id: fMl.id,
      tags: ["final"],
    });
    const c3 = await store.createClassroom(owner, "Dynamic Programming", {
      folder_id: fAlgo.id,
      tags: ["Midterm", "dp"],
    });
    const c4 = await store.createClassroom(owner, "Gradient Boosting Notes", {
      tags: ["midterm"],
    });

    // Update c2 via renameClassroom with bounded tags (>12 tags and >32 chars) and optimistic revision check
    const manyTags = Array.from({ length: 20 }, (_, i) => `tag-${i}-${"x".repeat(40)}`);
    const updatedC2 = await store.renameClassroom(
      owner,
      c2.id,
      "Support Vector Machines",
      c2.revision,
      { folder_id: fMl.id, tags: manyTags },
    );
    assert.equal(updatedC2.revision, 1);
    assert.equal(updatedC2.tags.length, 12);
    assert.ok(updatedC2.tags.every((t) => t.length <= 32));

    // Stale revision fails with 409
    await assert.rejects(
      () =>
        store.renameClassroom(owner, c2.id, "Stale", 0, {
          folder_id: null,
          tags: [],
        }),
      (err) => err?.status === 409,
    );

    // 1. Non-search filter: folderId + tag
    const mlMidterm = await store.managedClassrooms(owner, false, "", 0, "all", {
      folderId: fMl.id,
      tag: "midterm",
    });
    assert.equal(mlMidterm.total, 1);
    assert.equal(mlMidterm.classrooms[0].id, c1.id);
    assert.equal(mlMidterm.classrooms[0].folder_name, "Machine Learning");
    const folderSummary = await store.listFolders(owner);
    assert.ok(folderSummary.available_tags.includes("midterm"));

    // 2. Non-search filter: unfiled sentinel
    const unfiled = await store.managedClassrooms(owner, false, "", 0, "all", {
      folderId: "unfiled",
    });
    assert.equal(unfiled.total, 1);
    assert.equal(unfiled.classrooms[0].id, c4.id);

    // 3. FTS5 search (>=3 chars) + folderId + tag
    const ftsFiltered = await store.managedClassrooms(
      owner,
      false,
      "Gradient",
      0,
      "all",
      { folderId: fMl.id, tag: "MIDTERM" },
    );
    assert.equal(ftsFiltered.total, 1);
    assert.equal(ftsFiltered.classrooms[0].id, c1.id);

    const ftsUnfiled = await store.managedClassrooms(
      owner,
      false,
      "Gradient",
      0,
      "all",
      { folderId: "unfiled", tag: "midterm" },
    );
    assert.equal(ftsUnfiled.total, 1);
    assert.equal(ftsUnfiled.classrooms[0].id, c4.id);

    // 4. LIKE search (<3 chars) + folderId + tag
    const likeFiltered = await store.managedClassrooms(
      owner,
      false,
      "Gr",
      0,
      "all",
      { folderId: fMl.id, tag: "midterm" },
    );
    assert.equal(likeFiltered.total, 1);
    assert.equal(likeFiltered.classrooms[0].id, c1.id);

    // 5. Case-insensitive tag match across folders
    const allMidterm = await store.managedClassrooms(owner, false, "", 0, "all", {
      tag: "midterm",
    });
    assert.equal(allMidterm.total, 3);
    assert.deepEqual(
      new Set(allMidterm.classrooms.map((c) => c.id)),
      new Set([c1.id, c3.id, c4.id]),
    );
  } finally {
    activeDb = prevDb;
    sqlite.close();
  }
});

test("classroomSelectColumns options object supports combined #156 + #157 columns and readClassroomTranscriptForSummary returns folder/tags", async () => {
  // Verify options-object signature prevents positional boolean swaps
  assert.equal(
    store.classroomSelectColumns({
      withSpeakers: true,
      withSpeakerLabelsRevision: true,
      withFolders: true,
      alias: "c",
    }),
    "c.id,c.title,c.created_at,c.notes,c.speaker_labels,c.speaker_labels_revision,c.folder_id,f.name AS folder_name,c.tags,c.revision,c.segments_revision",
  );
  assert.equal(
    store.classroomSelectColumns({
      withSpeakers: true,
      withSpeakerLabelsRevision: false,
      withFolders: true,
      alias: "c",
    }),
    "c.id,c.title,c.created_at,c.notes,c.speaker_labels,c.folder_id,f.name AS folder_name,c.tags,c.revision,c.segments_revision",
  );
  assert.equal(
    store.classroomSelectColumns({
      withSpeakers: false,
      withSpeakerLabelsRevision: true,
      withFolders: false,
    }),
    "id,title,created_at,notes,speaker_labels_revision,revision,segments_revision",
  );

  // Combined #156 + #157 SQL execution regression test
  const prevDb = activeDb;
  const sqlite = await createMigratedDb();
  try {
    const owner = "owner-combined-156-157";
    const folder = await store.createFolder(owner, "CS 224N");
    const created = await store.createClassroom(owner, "Transformers", {
      folder_id: folder.id,
      tags: ["attention", "nlp"],
    });
    sqlite
      .prepare("UPDATE classrooms SET speaker_labels_revision = 4 WHERE id = ?")
      .run(created.id);

    const combinedCols = store.classroomSelectColumns({
      withSpeakers: true,
      withSpeakerLabelsRevision: true,
      withFolders: true,
      alias: "c",
    });
    const combinedRow = sqlite
      .prepare(
        `SELECT ${combinedCols} FROM classrooms AS c LEFT JOIN folders AS f ON f.id=c.folder_id AND f.owner=c.owner WHERE c.id=? AND c.owner=?`,
      )
      .get(created.id, owner);
    assert.equal(combinedRow.id, created.id);
    assert.equal(combinedRow.speaker_labels_revision, 4);
    assert.equal(combinedRow.folder_id, folder.id);
    assert.equal(combinedRow.folder_name, "CS 224N");
    assert.equal(combinedRow.tags, JSON.stringify(["attention", "nlp"]));

    // readClassroomTranscriptForSummary should return folder metadata & tags
    const summaryRead = await store.readClassroomTranscriptForSummary(
      owner,
      created.id,
    );
    assert.equal(summaryRead.classroom.folder_id, folder.id);
    assert.equal(summaryRead.classroom.folder_name, "CS 224N");
    assert.deepEqual(summaryRead.classroom.tags, ["attention", "nlp"]);
  } finally {
    activeDb = prevDb;
    sqlite.close();
  }
});

test("Pre-0015 database fallback returns 503 for folder/tag mutations and preserves legacy classroom operations", async () => {
  const prevDb = activeDb;
  const files = await migrationFiles();
  const pre0015 = files.filter((f) => f.name < "0015_");
  const sqlite = new DatabaseSync(":memory:");
  for (const file of pre0015) await execMigration(sqlite, file.fullPath);
  activeDb = createD1Adapter(sqlite);
  try {
    const owner = "owner-pre-0015";
    const fakeFolderId = crypto.randomUUID();

    // Folder CRUD returns 503 instead of raw 500
    await assert.rejects(
      () => store.createFolder(owner, "CS 101"),
      (err) => err?.status === 503,
    );
    await assert.rejects(
      () => store.renameFolder(owner, fakeFolderId, "CS 102"),
      (err) => err?.status === 503,
    );
    await assert.rejects(
      () => store.deleteFolder(owner, fakeFolderId),
      (err) => err?.status === 503,
    );

    // createClassroom with folder_id or non-empty tags returns 503 instead of 500
    await assert.rejects(
      () => store.createClassroom(owner, "With Folder", { folder_id: fakeFolderId }),
      (err) => err?.status === 503,
    );
    await assert.rejects(
      () => store.createClassroom(owner, "With Tags", { tags: ["midterm"] }),
      (err) => err?.status === 503,
    );

    // Legacy createClassroom without folder/tags still works
    const created = await store.createClassroom(owner, "Legacy Lecture");
    assert.equal(created.title, "Legacy Lecture");
    assert.equal(created.folder_id, null);
    assert.deepEqual(created.tags, []);

    // listFolders degrades cleanly with unfiled count
    const folderSummary = await store.listFolders(owner);
    assert.deepEqual(folderSummary, {
      folders: [],
      unfiled_count: 1,
      available_tags: [],
    });

    // renameClassroom with folder_id or non-empty tags returns 503 instead of 500
    await assert.rejects(
      () =>
        store.renameClassroom(owner, created.id, "Renamed", created.revision, {
          folder_id: fakeFolderId,
        }),
      (err) => err?.status === 503,
    );
    await assert.rejects(
      () =>
        store.renameClassroom(owner, created.id, "Renamed", created.revision, {
          tags: ["midterm"],
        }),
      (err) => err?.status === 503,
    );

    // Title-only renameClassroom (or null folder_id + empty tags) still works
    const renamed = await store.renameClassroom(
      owner,
      created.id,
      "Legacy Renamed",
      created.revision,
      { folder_id: null, tags: [] },
    );
    assert.equal(renamed.title, "Legacy Renamed");
    assert.equal(renamed.revision, 1);

    // readClassroomTranscriptForSummary degrades cleanly on pre-0015 DB
    const summaryRead = await store.readClassroomTranscriptForSummary(
      owner,
      created.id,
    );
    assert.equal(summaryRead.classroom.title, "Legacy Renamed");
    assert.equal(summaryRead.classroom.folder_id, null);
    assert.deepEqual(summaryRead.classroom.tags, []);
  } finally {
    activeDb = prevDb;
    sqlite.close();
  }
});

test("deleteFolder detaches classrooms even when PRAGMA foreign_keys = OFF and listFolders tolerates corrupted tags JSON", async () => {
  const prevDb = activeDb;
  const sqlite = await createMigratedDb();
  try {
    sqlite.exec("PRAGMA foreign_keys = OFF");
    const owner = "owner-fk-off-and-bad-json";
    const folder = await store.createFolder(owner, "Physics 101");
    const c1 = await store.createClassroom(owner, "Mechanics", {
      folder_id: folder.id,
      tags: ["exam", "lab"],
    });
    const c2 = await store.createClassroom(owner, "Corrupted Tags Lecture", {
      folder_id: folder.id,
    });

    // Inject malformed tags JSON directly into SQLite
    sqlite
      .prepare("UPDATE classrooms SET tags = ? WHERE id = ?")
      .run("{corrupted-json", c2.id);

    // listFolders should not throw and should still return valid tags from c1
    const summaryBefore = await store.listFolders(owner);
    assert.equal(summaryBefore.folders.length, 1);
    assert.equal(summaryBefore.folders[0].classroom_count, 2);
    assert.deepEqual(summaryBefore.available_tags, ["exam", "lab"]);

    // deleteFolder with foreign_keys = OFF must still clear folder_id on classrooms
    const deleted = await store.deleteFolder(owner, folder.id);
    assert.deepEqual(deleted, { deleted: true, id: folder.id });

    const c1After = await store.classroom(owner, c1.id);
    const c2After = await store.classroom(owner, c2.id);
    assert.equal(c1After.folder_id, null);
    assert.equal(c1After.folder_name, null);
    assert.equal(c2After.folder_id, null);
    assert.deepEqual(c2After.tags, []);
  } finally {
    activeDb = prevDb;
    sqlite.close();
  }
});

test("readSegmentGroup resolves standalone, anchor, follower, and retired segments in 2 SQL statements with schema fallbacks and auth/deleted checks", async () => {
  const executed = [];
  const batches = [];
  const sqlite = await createMigratedDb(
    (sql) => executed.push(sql),
    (batch) => batches.push(batch),
  );
  const owner = "owner-seg-group";
  const otherOwner = "owner-other";
  const room = await store.createClassroom(owner, "Targeted Conflict Lecture");

  const sStandalone = crypto.randomUUID();
  const sAnchor = crypto.randomUUID();
  const sFollower1 = crypto.randomUUID();
  const sFollower2 = crypto.randomUUID();
  const sUnrelated = crypto.randomUUID();

  await store.saveSegments(owner, room.id, [
    {
      id: sStandalone,
      offset_ms: 1000,
      english: "Standalone line.",
      chinese: "独立句子。",
      translation_group: [],
      speaker: "speaker_1",
    },
    {
      id: sAnchor,
      offset_ms: 2000,
      english: "First half of sentence",
      chinese: "完整合并译文。",
      translation_group: [sAnchor, sFollower1, sFollower2],
      speaker: "speaker_2",
    },
    {
      id: sFollower1,
      offset_ms: 3000,
      english: "middle part",
      chinese: "",
      translation_group: [],
      speaker: "speaker_2",
    },
    {
      id: sFollower2,
      offset_ms: 4000,
      english: "and ending.",
      chinese: "",
      translation_group: [],
      speaker: "speaker_2",
    },
    {
      id: sUnrelated,
      offset_ms: 5000,
      english: "Unrelated line.",
      chinese: "无关句子。",
      translation_group: [],
    },
  ]);

  // 1. Standalone segment read executes 1 batch of 2 SQL statements and returns only that segment
  executed.length = 0;
  batches.length = 0;
  const standaloneRes = await store.readSegmentGroup(
    owner,
    room.id,
    sStandalone,
  );
  assert.equal(batches.length, 1, "expected 1 D1 batch");
  assert.equal(executed.length, 2, "expected exactly 2 SQL statements");
  assert.equal(standaloneRes.classroom.id, room.id);
  assert.equal(standaloneRes.classroom.title, "Targeted Conflict Lecture");
  assert.equal(standaloneRes.classroom.segments_revision, 1);
  assert.deepEqual(
    standaloneRes.segments.map((s) => s.id),
    [sStandalone],
  );
  assert.equal(standaloneRes.segments[0].speaker, "speaker_1");

  // Verify EXPLAIN QUERY PLAN does not full-scan segments
  const groupSql = executed[1];
  const planLines = sqlite
    .prepare("EXPLAIN QUERY PLAN " + groupSql)
    .all()
    .map((r) => r.detail);
  for (const line of planLines) {
    assert.ok(
      !/\bSCAN\s+segments\b/i.test(line),
      `readSegmentGroup must not full-scan segments: ${planLines.join(" | ")}`,
    );
  }

  // 2. Follower lookup resolves anchor + all group members in seq order in 2 SQL statements
  executed.length = 0;
  batches.length = 0;
  const followerRes = await store.readSegmentGroup(owner, room.id, sFollower2);
  assert.equal(batches.length, 1);
  assert.equal(executed.length, 2);
  assert.deepEqual(
    followerRes.segments.map((s) => s.id),
    [sAnchor, sFollower1, sFollower2],
  );

  // 3. Anchor lookup also returns full group
  const anchorRes = await store.readSegmentGroup(owner, room.id, sAnchor);
  assert.deepEqual(
    anchorRes.segments.map((s) => s.id),
    [sAnchor, sFollower1, sFollower2],
  );

  // 4. Retired follower (after group dissolution via updateSegment with empty chinese) resolves surviving anchor
  await store.updateSegment(owner, room.id, sAnchor, {
    english: "Edited single sentence.",
    chinese: "",
  });
  const retiredRes = await store.readSegmentGroup(owner, room.id, sFollower1);
  assert.deepEqual(
    retiredRes.segments.map((s) => s.id),
    [sAnchor],
  );
  assert.equal(retiredRes.segments[0].english, "Edited single sentence.");
  assert.equal(retiredRes.segments[0].manually_edited, true);
  assert.deepEqual(retiredRes.retired_segment_ids, [sFollower1]);

  // 5. Cross-owner, missing segment, and soft-deleted classroom return 404
  await assert.rejects(
    () => store.readSegmentGroup(otherOwner, room.id, sStandalone),
    (err) => err?.status === 404,
  );
  await assert.rejects(
    () => store.readSegmentGroup(owner, room.id, crypto.randomUUID()),
    (err) => err?.status === 404,
  );
  await store.deleteClassroom(owner, room.id, 0);
  await assert.rejects(
    () => store.readSegmentGroup(owner, room.id, sStandalone),
    (err) => err?.status === 404,
  );

  sqlite.close();

  // 6. Legacy 0009 DB (no manually_edited, speaker, or retired_segments) falls back cleanly
  const files = await migrationFiles();
  const upTo0009 = files.filter((f) => f.name < "0010_");
  const legacySqlite = new DatabaseSync(":memory:");
  for (const file of upTo0009) await execMigration(legacySqlite, file.fullPath);
  const prevDb = activeDb;
  activeDb = createD1Adapter(legacySqlite);
  try {
    const legacyRoom = await store.createClassroom(owner, "Legacy 0009 Room");
    const l1 = crypto.randomUUID();
    const l2 = crypto.randomUUID();
    await store.saveSegments(owner, legacyRoom.id, [
      {
        id: l1,
        offset_ms: 1000,
        english: "Legacy part one",
        chinese: "旧版合并译文",
        translation_group: [l1, l2],
      },
      {
        id: l2,
        offset_ms: 2000,
        english: "part two.",
        chinese: "",
        translation_group: [],
      },
    ]);
    const legacyRes = await store.readSegmentGroup(owner, legacyRoom.id, l2);
    assert.equal(legacyRes.classroom.title, "Legacy 0009 Room");
    assert.deepEqual(
      legacyRes.segments.map((s) => s.id),
      [l1, l2],
    );
    await assert.rejects(
      () => store.readSegmentGroup(owner, legacyRoom.id, crypto.randomUUID()),
      (err) => err?.status === 404,
    );
  } finally {
    activeDb = prevDb;
    legacySqlite.close();
  }
});

test("readSegmentGroup handles corrupted/non-array translation_group JSON and retired followers with missing or retired anchors", async () => {
  const sqlite = await createMigratedDb();
  const owner = "owner-seg-group-edge";
  try {
    const room = await store.createClassroom(owner, "Edge Case Lecture");
    const sCorrupt = crypto.randomUUID();
    const sNonArrayObj = crypto.randomUUID();
    const sNonArrayNum = crypto.randomUUID();
    const sAnchorBadJson = crypto.randomUUID();
    const sFollowerOfBadJsonAnchor = crypto.randomUUID();
    const sRetiredMissingAnchor = crypto.randomUUID();
    const sMissingAnchor = crypto.randomUUID();
    const sRetiredChainedFollower = crypto.randomUUID();
    const sRetiredChainedAnchor = crypto.randomUUID();
    const sFinalAnchor = crypto.randomUUID();

    await store.saveSegments(owner, room.id, [
      {
        id: sCorrupt,
        offset_ms: 1000,
        english: "Corrupt JSON row.",
        chinese: "损坏 JSON。",
        translation_group: [],
      },
      {
        id: sNonArrayObj,
        offset_ms: 2000,
        english: "Object JSON row.",
        chinese: "对象 JSON。",
        translation_group: [],
      },
      {
        id: sNonArrayNum,
        offset_ms: 3000,
        english: "Number JSON row.",
        chinese: "数字 JSON。",
        translation_group: [],
      },
      {
        id: sAnchorBadJson,
        offset_ms: 4000,
        english: "Anchor with bad JSON.",
        chinese: "损坏锚点。",
        translation_group: [sAnchorBadJson, sFollowerOfBadJsonAnchor],
      },
      {
        id: sFollowerOfBadJsonAnchor,
        offset_ms: 5000,
        english: "Follower of bad JSON anchor.",
        chinese: "",
        translation_group: [],
      },
      {
        id: sFinalAnchor,
        offset_ms: 6000,
        english: "Final surviving anchor.",
        chinese: "最终锚点。",
        translation_group: [],
      },
    ]);

    // Corrupt translation_group values directly in SQLite to verify json_valid/json_type guards
    sqlite
      .prepare("UPDATE segments SET translation_group = ? WHERE id = ?")
      .run("{invalid json", sCorrupt);
    sqlite
      .prepare("UPDATE segments SET translation_group = ? WHERE id = ?")
      .run('{"not":"an array"}', sNonArrayObj);
    sqlite
      .prepare("UPDATE segments SET translation_group = ? WHERE id = ?")
      .run("12345", sNonArrayNum);
    sqlite
      .prepare("UPDATE segments SET translation_group = ? WHERE id = ?")
      .run("{broken anchor json", sAnchorBadJson);

    const corruptRes = await store.readSegmentGroup(owner, room.id, sCorrupt);
    assert.deepEqual(
      corruptRes.segments.map((s) => s.id),
      [sCorrupt],
    );
    assert.deepEqual(corruptRes.segments[0].translation_group, []);

    const objRes = await store.readSegmentGroup(owner, room.id, sNonArrayObj);
    assert.deepEqual(
      objRes.segments.map((s) => s.id),
      [sNonArrayObj],
    );
    assert.deepEqual(objRes.segments[0].translation_group, []);

    const numRes = await store.readSegmentGroup(owner, room.id, sNonArrayNum);
    assert.deepEqual(
      numRes.segments.map((s) => s.id),
      [sNonArrayNum],
    );
    assert.deepEqual(numRes.segments[0].translation_group, []);

    // Follower whose anchor has corrupted translation_group still resolves via translation_anchor_id
    const followerOfBadAnchorRes = await store.readSegmentGroup(
      owner,
      room.id,
      sFollowerOfBadJsonAnchor,
    );
    assert.deepEqual(
      followerOfBadAnchorRes.segments.map((s) => s.id),
      [sAnchorBadJson, sFollowerOfBadJsonAnchor],
    );

    // Retired follower whose anchor is missing from segments returns segments: [] + retired_segment_ids
    sqlite
      .prepare(
        "INSERT INTO retired_segments (id, classroom_id, owner, anchor_id) VALUES (?, ?, ?, ?)",
      )
      .run(sRetiredMissingAnchor, room.id, owner, sMissingAnchor);
    const missingAnchorRes = await store.readSegmentGroup(
      owner,
      room.id,
      sRetiredMissingAnchor,
    );
    assert.equal(missingAnchorRes.classroom.id, room.id);
    assert.deepEqual(missingAnchorRes.segments, []);
    assert.deepEqual(missingAnchorRes.retired_segment_ids, [
      sRetiredMissingAnchor,
    ]);

    // Retired follower whose anchor was itself later retired (single-hop lookup) returns segments: [] + retired_segment_ids
    sqlite
      .prepare(
        "INSERT INTO retired_segments (id, classroom_id, owner, anchor_id) VALUES (?, ?, ?, ?)",
      )
      .run(sRetiredChainedFollower, room.id, owner, sRetiredChainedAnchor);
    sqlite
      .prepare(
        "INSERT INTO retired_segments (id, classroom_id, owner, anchor_id) VALUES (?, ?, ?, ?)",
      )
      .run(sRetiredChainedAnchor, room.id, owner, sFinalAnchor);
    const chainedRetiredRes = await store.readSegmentGroup(
      owner,
      room.id,
      sRetiredChainedFollower,
    );
    assert.equal(chainedRetiredRes.classroom.id, room.id);
    assert.deepEqual(chainedRetiredRes.segments, []);
    assert.deepEqual(chainedRetiredRes.retired_segment_ids, [
      sRetiredChainedFollower,
    ]);
  } finally {
    sqlite.close();
  }
});

test("Drizzle migration 0017 creates partial folder index, classroom_tags table/indexes, backfills active and trashed tags idempotently, and enforces ON DELETE CASCADE", async () => {
  const files = await migrationFiles();
  const pre0017 = files.filter((f) => f.name < "0017_");
  const migration0017 = files.find((f) => f.name.startsWith("0017_"));
  assert.ok(migration0017, "Expected 0017 migration file");

  const sqlite = new DatabaseSync(":memory:");
  try {
    sqlite.exec("PRAGMA foreign_keys = ON");
    for (const file of pre0017) await execMigration(sqlite, file.fullPath);

    const owner = "owner-0017-backfill";
    const cActive = crypto.randomUUID();
    const cTrashed = crypto.randomUUID();
    const cBadJson = crypto.randomUUID();
    const now = new Date().toISOString();

    const insertClass = sqlite.prepare(
      "INSERT INTO classrooms(id,owner,title,created_at,tags,deleted_at) VALUES (?,?,?,?,?,?)",
    );
    insertClass.run(
      cActive,
      owner,
      "Active Lecture",
      now,
      JSON.stringify(["Midterm", "midterm", "  NLP  ", "", 42, "Exam"]),
      null,
    );
    insertClass.run(
      cTrashed,
      owner,
      "Trashed Lecture",
      now,
      JSON.stringify(["Archive", "Midterm"]),
      now,
    );
    insertClass.run(cBadJson, owner, "Corrupted Tags", now, "{not-valid-json", null);

    await execMigration(sqlite, migration0017.fullPath);

    const indexes = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type='index'")
      .all()
      .map((r) => r.name);
    for (const expectedIndex of [
      "idx_classrooms_owner_folder_created",
      "idx_classrooms_owner_active_folder_created",
      "idx_classroom_tags_owner_active_tag",
      "idx_classroom_tags_owner_classroom",
    ]) {
      assert.ok(
        indexes.includes(expectedIndex),
        `Expected index ${expectedIndex} after 0017 migration`,
      );
    }

    const readTags = () =>
      sqlite
        .prepare(
          "SELECT classroom_id, tag_lower, display_tag, is_active FROM classroom_tags WHERE owner=? ORDER BY classroom_id, tag_lower",
        )
        .all(owner)
        .map((r) => ({
          classroom_id: r.classroom_id,
          tag_lower: r.tag_lower,
          display_tag: r.display_tag,
          is_active: r.is_active,
        }));

    const expected = [
      { classroom_id: cActive, tag_lower: "exam", display_tag: "Exam", is_active: 1 },
      { classroom_id: cActive, tag_lower: "midterm", display_tag: "Midterm", is_active: 1 },
      { classroom_id: cActive, tag_lower: "nlp", display_tag: "NLP", is_active: 1 },
      { classroom_id: cTrashed, tag_lower: "archive", display_tag: "Archive", is_active: 0 },
      { classroom_id: cTrashed, tag_lower: "midterm", display_tag: "Midterm", is_active: 0 },
    ].sort((a, b) =>
      a.classroom_id === b.classroom_id
        ? a.tag_lower.localeCompare(b.tag_lower)
        : a.classroom_id.localeCompare(b.classroom_id),
    );
    assert.deepEqual(readTags(), expected);

    // Re-running the backfill INSERT OR IGNORE must be idempotent
    const sql = await readFile(migration0017.fullPath, "utf8");
    const backfillStmt = sql
      .split("--> statement-breakpoint")
      .map((s) => s.trim())
      .find((s) => /^INSERT\b/i.test(s));
    assert.ok(backfillStmt, "Expected backfill INSERT statement in 0017 migration");
    sqlite.exec(backfillStmt);
    assert.deepEqual(readTags(), expected);

    // ON DELETE CASCADE cleans up classroom_tags on hard delete
    sqlite.prepare("DELETE FROM classrooms WHERE id=?").run(cTrashed);
    const remaining = sqlite
      .prepare("SELECT COUNT(*) AS n FROM classroom_tags WHERE classroom_id=?")
      .get(cTrashed);
    assert.equal(remaining.n, 0);
  } finally {
    sqlite.close();
  }
});

test("classroom_tags stays atomically synchronized across create, rename, trash, restore, and rejects stale revisions without mutating classroom_tags", async () => {
  const prevDb = activeDb;
  const batches = [];
  const sqlite = await createMigratedDb(undefined, (batch) => batches.push(batch));
  try {
    const owner = "owner-tags-sync";
    const readTagRows = (classroomId) =>
      sqlite
        .prepare(
          "SELECT tag_lower, display_tag, is_active FROM classroom_tags WHERE owner=? AND classroom_id=? ORDER BY tag_lower",
        )
        .all(owner, classroomId)
        .map((r) => ({
          tag_lower: r.tag_lower,
          display_tag: r.display_tag,
          is_active: r.is_active,
        }));

    // 1. createClassroom with tags writes classrooms + classroom_tags in 1 d1.batch
    batches.length = 0;
    const c1 = await store.createClassroom(owner, "Linear Algebra", {
      tags: ["Exam", "Math"],
    });
    assert.equal(batches.length, 1);
    assert.ok(batches[0].some((s) => /INSERT OR IGNORE INTO classroom_tags/i.test(s.sql)));
    assert.deepEqual(readTagRows(c1.id), [
      { tag_lower: "exam", display_tag: "Exam", is_active: 1 },
      { tag_lower: "math", display_tag: "Math", is_active: 1 },
    ]);

    // 2. createClassroom with 0 tags, then renameClassroom 0 -> N tags
    const c2 = await store.createClassroom(owner, "Calculus");
    assert.deepEqual(readTagRows(c2.id), []);
    batches.length = 0;
    const c2Rev1 = await store.renameClassroom(owner, c2.id, "Calculus I", c2.revision, {
      tags: ["midterm", "Review"],
    });
    assert.equal(batches.length, 1);
    assert.deepEqual(readTagRows(c2.id), [
      { tag_lower: "midterm", display_tag: "midterm", is_active: 1 },
      { tag_lower: "review", display_tag: "Review", is_active: 1 },
    ]);

    // 3. renameClassroom case-only change + remove/add tags + FTS title update in 1 d1.batch
    batches.length = 0;
    const c2Rev2 = await store.renameClassroom(
      owner,
      c2.id,
      "Calculus Advanced",
      c2Rev1.revision,
      { tags: ["Midterm", "Homework"] },
    );
    assert.equal(batches.length, 1);
    assert.deepEqual(readTagRows(c2.id), [
      { tag_lower: "homework", display_tag: "Homework", is_active: 1 },
      { tag_lower: "midterm", display_tag: "Midterm", is_active: 1 },
    ]);
    // Verify FTS title update also succeeded (changes() was not clobbered)
    const ftsAfterRename = await store.managedClassrooms(
      owner,
      false,
      "Calculus Advanced",
      0,
      "all",
      { tag: "homework" },
    );
    assert.equal(ftsAfterRename.total, 1);
    assert.equal(ftsAfterRename.classrooms[0].id, c2.id);

    // 4. Stale-revision renameClassroom (off by 1) returns 409 and leaves classroom_tags untouched
    await assert.rejects(
      () =>
        store.renameClassroom(owner, c2.id, "Stale Title", c2Rev1.revision, {
          tags: ["stale-tag"],
        }),
      (err) => err?.status === 409,
    );
    assert.deepEqual(readTagRows(c2.id), [
      { tag_lower: "homework", display_tag: "Homework", is_active: 1 },
      { tag_lower: "midterm", display_tag: "Midterm", is_active: 1 },
    ]);

    // 5. Clear all tags on c2 (N -> 0)
    const c2Rev3 = await store.renameClassroom(
      owner,
      c2.id,
      "Calculus Advanced",
      c2Rev2.revision,
      { tags: [] },
    );
    assert.equal(c2Rev3.revision, 3);
    assert.deepEqual(readTagRows(c2.id), []);

    // 6. Stale-revision deleteClassroom returns 409 and leaves is_active = 1 untouched
    await assert.rejects(
      () => store.deleteClassroom(owner, c1.id, c1.revision + 99),
      (err) => err?.status === 409,
    );
    assert.deepEqual(readTagRows(c1.id), [
      { tag_lower: "exam", display_tag: "Exam", is_active: 1 },
      { tag_lower: "math", display_tag: "Math", is_active: 1 },
    ]);

    // 7. deleteClassroom sets is_active = 0 in 1 d1.batch; hidden from listFolders, visible in trash filter
    batches.length = 0;
    await store.deleteClassroom(owner, c1.id, c1.revision);
    assert.equal(batches.length, 1);
    assert.ok(batches[0].some((s) => /UPDATE classroom_tags SET is_active=0/i.test(s.sql)));
    assert.deepEqual(readTagRows(c1.id), [
      { tag_lower: "exam", display_tag: "Exam", is_active: 0 },
      { tag_lower: "math", display_tag: "Math", is_active: 0 },
    ]);
    assert.deepEqual((await store.listFolders(owner)).available_tags, []);
    const trashFiltered = await store.managedClassrooms(owner, true, "", 0, "all", {
      tag: "exam",
    });
    assert.equal(trashFiltered.total, 1);
    assert.equal(trashFiltered.classrooms[0].id, c1.id);

    // 8. restoreClassroom sets is_active = 1 in 1 d1.batch and restores tags in listFolders
    batches.length = 0;
    await store.restoreClassroom(owner, c1.id);
    assert.equal(batches.length, 1);
    assert.ok(batches[0].some((s) => /UPDATE classroom_tags SET is_active=1/i.test(s.sql)));
    assert.deepEqual(readTagRows(c1.id), [
      { tag_lower: "exam", display_tag: "Exam", is_active: 1 },
      { tag_lower: "math", display_tag: "Math", is_active: 1 },
    ]);
    assert.deepEqual((await store.listFolders(owner)).available_tags, ["Exam", "Math"]);
  } finally {
    activeDb = prevDb;
    sqlite.close();
  }
});

test("listFolders and tag-filtered listing/search use covering indexes with zero correlated folder count subqueries and zero json_each scans", async () => {
  const prevDb = activeDb;
  const batches = [];
  const sqlite = await createMigratedDb(undefined, (batch) => batches.push(batch));
  try {
    const owner = "owner-explain-tags";
    const f1 = await store.createFolder(owner, "Systems");
    const f2 = await store.createFolder(owner, "Algorithms");
    const c1 = await store.createClassroom(owner, "Distributed Consensus", {
      folder_id: f1.id,
      tags: ["Raft", "Systems"],
    });
    const c2 = await store.createClassroom(owner, "Graph Traversal", {
      folder_id: f2.id,
      tags: ["Algorithms"],
    });
    const c3 = await store.createClassroom(owner, "Unfiled Notes", {
      tags: ["raft"],
    });
    await store.deleteClassroom(owner, c2.id, c2.revision);

    // 1. listFolders plan verification
    batches.length = 0;
    const summary = await store.listFolders(owner);
    assert.equal(batches.length, 1);
    assert.equal(batches[0].length, 3);
    assert.equal(summary.unfiled_count, 1);
    assert.deepEqual(
      summary.folders.map((f) => [f.name, f.classroom_count]),
      [
        ["Algorithms", 0],
        ["Systems", 1],
      ],
    );
    assert.deepEqual(summary.available_tags, ["raft", "Systems"]);

    // Verify foldersStmt has no correlated COUNT subquery
    assert.doesNotMatch(batches[0][0].sql, /SELECT COUNT/i);
    // Verify countsStmt uses idx_classrooms_owner_active_folder_created
    const countsPlan = sqlite
      .prepare("EXPLAIN QUERY PLAN " + batches[0][1].sql)
      .all(...batches[0][1].params)
      .map((r) => r.detail)
      .join("\n");
    assert.match(countsPlan, /idx_classrooms_owner_active_folder_created/);
    // Verify tagsStmt uses covering index idx_classroom_tags_owner_active_tag
    const tagsPlan = sqlite
      .prepare("EXPLAIN QUERY PLAN " + batches[0][2].sql)
      .all(...batches[0][2].params)
      .map((r) => r.detail)
      .join("\n");
    assert.match(tagsPlan, /COVERING INDEX idx_classroom_tags_owner_active_tag/);

    // 2. managedClassrooms tag filter (active & trash) plan verification
    for (const [trash, tag, expectedIds] of [
      [false, "RAFT", [c3.id, c1.id]],
      [true, "algorithms", [c2.id]],
    ]) {
      batches.length = 0;
      const res = await store.managedClassrooms(owner, trash, "", 0, "all", { tag });
      assert.equal(res.total, expectedIds.length);
      assert.deepEqual(new Set(res.classrooms.map((c) => c.id)), new Set(expectedIds));
      assert.equal(batches.length, 1);
      for (const stmt of batches[0]) {
        const plan = sqlite
          .prepare("EXPLAIN QUERY PLAN " + stmt.sql)
          .all(...stmt.params)
          .map((r) => r.detail)
          .join("\n");
        assert.doesNotMatch(plan, /json_each/i);
        assert.match(plan, /sqlite_autoindex_classroom_tags_1 \(owner=\? AND tag_lower=\?\)/);
      }
    }

    // 3. FTS search (>=3 chars) + tag filter plan verification
    batches.length = 0;
    const ftsRes = await store.managedClassrooms(owner, false, "Distributed", 0, "all", {
      tag: "raft",
    });
    assert.equal(ftsRes.total, 1);
    assert.equal(ftsRes.classrooms[0].id, c1.id);
    for (const stmt of batches[0]) {
      const plan = sqlite
        .prepare("EXPLAIN QUERY PLAN " + stmt.sql)
        .all(...stmt.params)
        .map((r) => r.detail)
        .join("\n");
      assert.doesNotMatch(plan, /json_each/i);
      assert.match(plan, /sqlite_autoindex_classroom_tags_1 \(owner=\? AND tag_lower=\?\)/);
    }

    // 4. LIKE search (<3 chars) + tag filter plan verification
    batches.length = 0;
    const likeRes = await store.managedClassrooms(owner, false, "Di", 0, "all", {
      tag: "raft",
    });
    assert.equal(likeRes.total, 1);
    assert.equal(likeRes.classrooms[0].id, c1.id);
    for (const stmt of batches[0]) {
      const plan = sqlite
        .prepare("EXPLAIN QUERY PLAN " + stmt.sql)
        .all(...stmt.params)
        .map((r) => r.detail)
        .join("\n");
      assert.doesNotMatch(plan, /json_each/i);
      assert.match(plan, /sqlite_autoindex_classroom_tags_1 \(owner=\? AND tag_lower=\?\)/);
    }
  } finally {
    activeDb = prevDb;
    sqlite.close();
  }
});

test("Pre-0017 (0015/0016) database fallback preserves folder counts, tag discovery, tag filtering, and classroom mutations without classroom_tags", async () => {
  const prevDb = activeDb;
  const files = await migrationFiles();
  const pre0017 = files.filter((f) => f.name < "0017_");
  const sqlite = new DatabaseSync(":memory:");
  for (const file of pre0017) await execMigration(sqlite, file.fullPath);
  activeDb = createD1Adapter(sqlite);
  try {
    const owner = "owner-pre-0017";
    const folder = await store.createFolder(owner, "Legacy Folder");
    const c1 = await store.createClassroom(owner, "Quantum Mechanics", {
      folder_id: folder.id,
      tags: ["Physics", "Midterm"],
    });
    const c2 = await store.createClassroom(owner, "Quantum Optics", {
      tags: ["physics"],
    });

    const summary = await store.listFolders(owner);
    assert.equal(summary.folders.length, 1);
    assert.equal(summary.folders[0].classroom_count, 1);
    assert.equal(summary.unfiled_count, 1);
    assert.deepEqual(summary.available_tags, ["Midterm", "physics"]);

    const listed = await store.managedClassrooms(owner, false, "", 0, "all", {
      tag: "PHYSICS",
    });
    assert.equal(listed.total, 2);

    const fts = await store.managedClassrooms(owner, false, "Mechanics", 0, "all", {
      tag: "midterm",
    });
    assert.equal(fts.total, 1);
    assert.equal(fts.classrooms[0].id, c1.id);

    const like = await store.managedClassrooms(owner, false, "Qu", 0, "all", {
      folderId: folder.id,
      tag: "midterm",
    });
    assert.equal(like.total, 1);
    assert.equal(like.classrooms[0].id, c1.id);

    const renamed = await store.renameClassroom(
      owner,
      c1.id,
      "Quantum Mechanics II",
      c1.revision,
      { tags: ["Final"] },
    );
    assert.deepEqual(renamed.tags, ["Final"]);

    await store.deleteClassroom(owner, c2.id, c2.revision);
    const trashed = await store.managedClassrooms(owner, true, "", 0, "all", {
      tag: "physics",
    });
    assert.equal(trashed.total, 1);
    assert.equal(trashed.classrooms[0].id, c2.id);

    const restored = await store.restoreClassroom(owner, c2.id);
    assert.equal(restored.id, c2.id);
    assert.deepEqual(restored.tags, ["physics"]);
  } finally {
    activeDb = prevDb;
    sqlite.close();
  }
});

test("withSchemaFallbacks caches each missing feature independently on a partially migrated database", async () => {
  const files = await migrationFiles();
  const upTo0012 = files.filter((f) => f.name <= "0012_retired_segments.sql");
  const sqlite = new DatabaseSync(":memory:");
  for (const file of upTo0012) {
    await execMigration(sqlite, file.fullPath);
  }

  const owner = "owner-fallback-0012";
  const roomId = crypto.randomUUID();
  const segId = crypto.randomUUID();
  sqlite
    .prepare(
      "INSERT INTO classrooms (id, owner, title, created_at) VALUES (?, ?, ?, ?)",
    )
    .run(roomId, owner, "Pre-0013 Partial Legacy", "2026-01-01T00:00:00.000Z");
  sqlite
    .prepare(
      "INSERT INTO segments (id, classroom_id, owner, offset_ms, english, chinese, translation_group, speaker) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      segId,
      roomId,
      owner,
      1000,
      "Hello partial legacy schema.",
      "你好，部分旧架构。",
      "[]",
      "speaker_1",
    );

  let queries = [];
  let errorCount = 0;
  const baseAdapter = createD1Adapter(sqlite, (sql) => {
    queries.push(sql);
  });
  const trackingDb = {
    prepare(sql) {
      const stmt = baseAdapter.prepare(sql);
      const origFirst = stmt.first.bind(stmt);
      const origAll = stmt.all.bind(stmt);
      const origRun = stmt.run.bind(stmt);
      stmt.first = async () => {
        try {
          return await origFirst();
        } catch (error) {
          errorCount += 1;
          throw error;
        }
      };
      stmt.all = async () => {
        try {
          return await origAll();
        } catch (error) {
          errorCount += 1;
          throw error;
        }
      };
      stmt.run = async () => {
        try {
          return await origRun();
        } catch (error) {
          errorCount += 1;
          throw error;
        }
      };
      return stmt;
    },
    async batch(stmts) {
      try {
        return await baseAdapter.batch(stmts);
      } catch (error) {
        errorCount += 1;
        throw error;
      }
    },
  };
  activeDb = trackingDb;

  try {
    const firstRead = await store.readClassroom(owner, roomId);
    assert.equal(firstRead.classroom.id, roomId);
    assert.deepEqual(firstRead.classroom.speaker_labels, {});
    assert.equal(firstRead.classroom.speaker_labels_revision, undefined);
    assert.equal(firstRead.classroom.folder_id, null);
    assert.deepEqual(firstRead.classroom.tags, []);
    assert.equal(firstRead.segments.length, 1);
    assert.equal(firstRead.segments[0].speaker, "speaker_1");
    assert.equal(firstRead.segments[0].bookmarked, undefined);
    assert.ok(
      errorCount >= 3,
      `Expected at least 3 fallback discoveries on 0012 DB, got ${errorCount}`,
    );

    // Second read on the same D1 handle should execute with zero retries and keep speakers enabled
    queries = [];
    errorCount = 0;
    const secondRead = await store.readClassroom(owner, roomId);
    assert.equal(errorCount, 0);
    assert.equal(secondRead.segments[0].speaker, "speaker_1");
    const joinedSql = queries.join("\n");
    assert.match(joinedSql, /\bspeaker_labels\b/);
    assert.match(joinedSql, /\bspeaker\b/);
    assert.doesNotMatch(joinedSql, /\bfolder_id\b/);
    assert.doesNotMatch(joinedSql, /\bspeaker_labels_revision\b/);
    assert.doesNotMatch(joinedSql, /\bbookmarked\b/);

    // Subsequent readSegmentGroup shares the same cached feature state (speakers=true, bookmarked=false)
    queries = [];
    errorCount = 0;
    const groupRes = await store.readSegmentGroup(owner, roomId, segId);
    assert.equal(errorCount, 0);
    assert.equal(groupRes.segments.length, 1);
    assert.equal(groupRes.segments[0].speaker, "speaker_1");
    assert.equal(groupRes.segments[0].bookmarked, undefined);
    const groupSql = queries.join("\n");
    assert.match(groupSql, /\bspeaker\b/);
    assert.doesNotMatch(groupSql, /\bbookmarked\b/);
  } finally {
    sqlite.close();
  }
});

test("withSchemaFallbacks caches all four missing features on pre-0011 DB and rethrows errors for already-cached flags", async () => {
  const files = await migrationFiles();
  const upTo0010 = files.filter(
    (f) => f.name <= "0010_segments_manually_edited.sql",
  );
  const sqlite = new DatabaseSync(":memory:");
  for (const file of upTo0010) {
    await execMigration(sqlite, file.fullPath);
  }

  const owner = "owner-fallback-0010";
  const roomId = crypto.randomUUID();
  const segId = crypto.randomUUID();
  sqlite
    .prepare(
      "INSERT INTO classrooms (id, owner, title, created_at) VALUES (?, ?, ?, ?)",
    )
    .run(roomId, owner, "Pre-0011 Legacy", "2026-01-01T00:00:00.000Z");
  sqlite
    .prepare(
      "INSERT INTO segments (id, classroom_id, owner, offset_ms, english, chinese, translation_group) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      segId,
      roomId,
      owner,
      500,
      "Hello pre-0011 legacy schema.",
      "你好，0011 之前的旧架构。",
      "[]",
    );

  let queries = [];
  let errors = [];
  let injectFolderError = false;
  const baseAdapter = createD1Adapter(sqlite, (sql) => {
    queries.push(sql);
  });
  const trackingDb = {
    prepare(sql) {
      const stmt = baseAdapter.prepare(sql);
      const origFirst = stmt.first.bind(stmt);
      const origAll = stmt.all.bind(stmt);
      const origRun = stmt.run.bind(stmt);
      stmt.first = async () => {
        if (injectFolderError) {
          const err = new Error("no such table: folders");
          errors.push(err.message);
          throw err;
        }
        try {
          return await origFirst();
        } catch (error) {
          errors.push(error instanceof Error ? error.message : String(error));
          throw error;
        }
      };
      stmt.all = async () => {
        try {
          return await origAll();
        } catch (error) {
          errors.push(error instanceof Error ? error.message : String(error));
          throw error;
        }
      };
      stmt.run = async () => {
        try {
          return await origRun();
        } catch (error) {
          errors.push(error instanceof Error ? error.message : String(error));
          throw error;
        }
      };
      return stmt;
    },
    async batch(stmts) {
      try {
        return await baseAdapter.batch(stmts);
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
        throw error;
      }
    },
  };
  activeDb = trackingDb;

  try {
    const firstRead = await store.readClassroom(owner, roomId);
    assert.equal(firstRead.classroom.id, roomId);
    assert.equal(firstRead.segments.length, 1);
    assert.equal(firstRead.segments[0].speaker, undefined);
    assert.equal(firstRead.segments[0].bookmarked, undefined);

    // Second read should have all four features cached as missing (no retries for those columns/tables)
    queries = [];
    errors = [];
    const secondRead = await store.readClassroom(owner, roomId);
    assert.deepEqual(
      errors.filter((msg) => !/retired_segments/i.test(msg)),
      [],
    );
    assert.equal(secondRead.classroom.id, roomId);
    const joinedSql = queries.join("\n");
    assert.doesNotMatch(joinedSql, /\bfolder_id\b/);
    assert.doesNotMatch(joinedSql, /\bspeaker_labels\b/);
    assert.doesNotMatch(joinedSql, /\bspeaker_labels_revision\b/);
    assert.doesNotMatch(joinedSql, /\bbookmarked\b/);

    // Error matching an already-cached false flag must rethrow immediately without retrying
    errors = [];
    injectFolderError = true;
    await assert.rejects(
      () => store.classroom(owner, roomId),
      /no such table: folders/,
    );
    assert.equal(errors.length, 1);
  } finally {
    sqlite.close();
  }
});

test("consolidated D1 batches enforce 1 roundtrip for hot paths and <=2 roundtrips for refineTranslations", async () => {
  let totalQueries = 0;
  let batchCount = 0;
  let batchedStmts = 0;
  let executedSql = [];
  const resetCounters = () => {
    totalQueries = 0;
    batchCount = 0;
    batchedStmts = 0;
    executedSql = [];
  };
  const roundtrips = () => totalQueries - batchedStmts + batchCount;

  const sqlite = await createMigratedDb(
    (sql) => {
      totalQueries += 1;
      executedSql.push(sql);
    },
    (stmts) => {
      batchCount += 1;
      batchedStmts += stmts.length;
    },
  );
  const owner = "owner-roundtrips";

  try {
    const created = await store.createClassroom(owner, "Batch Consolidation Class");

    // 1. saveSegments (ungrouped) -> exactly 1 D1 roundtrip
    const s1 = crypto.randomUUID();
    const s2 = crypto.randomUUID();
    const s3 = crypto.randomUUID();
    resetCounters();
    const segRes = await store.saveSegments(owner, created.id, [
      { id: s1, offset_ms: 0, english: "First segment.", chinese: "第一段。", speaker: "S1" },
      { id: s2, offset_ms: 1000, english: "Second segment.", chinese: "第二段。", speaker: "S1" },
      { id: s3, offset_ms: 2000, english: "Third segment.", chinese: "第三段。", speaker: "S1" },
    ]);
    assert.equal(roundtrips(), 1, "saveSegments (ungrouped) must execute in 1 D1 roundtrip");
    assert.equal(batchCount, 1);
    assert.equal(segRes.saved, 3);
    assert.equal(segRes.segments_revision, 1);

    // 1b. saveSegments (empty) -> 1 narrow roundtrip without reading notes or joining folders
    resetCounters();
    const emptySegRes = await store.saveSegments(owner, created.id, []);
    assert.equal(roundtrips(), 1, "saveSegments (empty) must execute in 1 D1 roundtrip");
    assert.equal(emptySegRes.saved, 0);
    assert.equal(emptySegRes.segments_revision, 1);
    assert.doesNotMatch(executedSql.join("\n"), /\bnotes\b/i);
    assert.doesNotMatch(executedSql.join("\n"), /\bfolders\b/i);

    // 2. saveNotes (non-empty) -> exactly 1 D1 roundtrip + updates FTS
    resetCounters();
    const afterNotes = await store.saveNotes(
      owner,
      created.id,
      "Detailed lecture notes about consensus algorithms.",
      created.revision,
    );
    assert.equal(roundtrips(), 1, "saveNotes must execute in 1 D1 roundtrip");
    assert.equal(batchCount, 1);
    assert.equal(afterNotes.notes, "Detailed lecture notes about consensus algorithms.");
    assert.equal(afterNotes.revision, created.revision + 1);
    const ftsNotesRow = sqlite
      .prepare(
        "SELECT content FROM classroom_search_fts WHERE owner=? AND classroom_id=? AND source_type='notes'",
      )
      .get(owner, created.id);
    assert.equal(
      ftsNotesRow?.content,
      "Detailed lecture notes about consensus algorithms.",
    );

    // 2b. saveNotes (clearing to empty) -> 1 D1 roundtrip + deletes FTS row
    resetCounters();
    const clearedNotes = await store.saveNotes(
      owner,
      created.id,
      "",
      afterNotes.revision,
    );
    assert.equal(roundtrips(), 1, "saveNotes (clear) must execute in 1 D1 roundtrip");
    assert.equal(clearedNotes.notes, "");
    assert.equal(clearedNotes.revision, afterNotes.revision + 1);
    const ftsNotesAfterClear = sqlite
      .prepare(
        "SELECT content FROM classroom_search_fts WHERE owner=? AND classroom_id=? AND source_type='notes'",
      )
      .get(owner, created.id);
    assert.equal(ftsNotesAfterClear, undefined);

    // Restore non-empty notes for readClassroomNotesWithAnalyses test
    const restoredNotes = await store.saveNotes(
      owner,
      created.id,
      "Restored notes for MCP.",
      clearedNotes.revision,
    );

    // 3. saveSpeakerLabels -> exactly 1 D1 roundtrip
    resetCounters();
    const afterSpeakers = await store.saveSpeakerLabels(
      owner,
      created.id,
      { S1: "Prof. Lin" },
      restoredNotes.speaker_labels_revision ?? 0,
    );
    assert.equal(roundtrips(), 1, "saveSpeakerLabels must execute in 1 D1 roundtrip");
    assert.equal(batchCount, 1);
    assert.deepEqual(afterSpeakers.speaker_labels, { S1: "Prof. Lin" });
    assert.equal(afterSpeakers.speaker_labels_revision, 1);

    // 4. saveAnalysis -> exactly 1 D1 roundtrip + updates FTS
    const reqId = crypto.randomUUID();
    resetCounters();
    const savedAnalysis = await store.saveAnalysis(
      owner,
      created.id,
      reqId,
      "Lecture Summary",
      "Consensus algorithms ensure safety and liveness.",
    );
    assert.equal(roundtrips(), 1, "saveAnalysis must execute in 1 D1 roundtrip");
    assert.equal(batchCount, 1);
    assert.equal(savedAnalysis.id, reqId);
    assert.equal(savedAnalysis.title, "Lecture Summary");
    const ftsSummaryRow = sqlite
      .prepare(
        "SELECT content FROM classroom_search_fts WHERE owner=? AND classroom_id=? AND source_type='summary' AND source_id=?",
      )
      .get(owner, created.id, reqId);
    assert.match(ftsSummaryRow?.content ?? "", /Lecture Summary/);
    assert.match(ftsSummaryRow?.content ?? "", /Consensus algorithms/);

    // 5. readAnalyses -> exactly 1 D1 roundtrip (no notes read)
    resetCounters();
    const analyses = await store.readAnalyses(owner, created.id);
    assert.equal(roundtrips(), 1, "readAnalyses must execute in 1 D1 roundtrip");
    assert.equal(batchCount, 1);
    assert.equal(analyses.length, 1);
    assert.equal(analyses[0].id, reqId);
    assert.doesNotMatch(executedSql.join("\n"), /\bnotes\b/i);

    // 6. readClassroomNotesWithAnalyses -> exactly 1 D1 roundtrip
    resetCounters();
    const mcpNotes = await store.readClassroomNotesWithAnalyses(owner, created.id);
    assert.equal(
      roundtrips(),
      1,
      "readClassroomNotesWithAnalyses must execute in 1 D1 roundtrip",
    );
    assert.equal(batchCount, 1);
    assert.equal(mcpNotes.classroom_id, created.id);
    assert.equal(mcpNotes.title, "Batch Consolidation Class");
    assert.equal(mcpNotes.notes, "Restored notes for MCP.");
    assert.equal(mcpNotes.analyses.length, 1);
    assert.equal(mcpNotes.analyses[0].id, reqId);

    // 7. refineTranslations -> at most 2 D1 roundtrips (2 on mutation, 1 on idempotent retry)
    const expectedRefine = [
      { id: s1, english: "First segment.", chinese: "第一段。", translation_group: [], speaker: "S1" },
      { id: s2, english: "Second segment.", chinese: "第二段。", translation_group: [], speaker: "S1" },
    ];
    const groupsRefine = [
      { ids: [s1, s2], translation: "第一与第二段合并精修译文。" },
    ];
    resetCounters();
    const refineRes = await store.refineTranslations(
      owner,
      created.id,
      expectedRefine,
      groupsRefine,
    );
    assert.ok(
      roundtrips() <= 2,
      `refineTranslations must execute in <=2 D1 roundtrips, got ${roundtrips()}`,
    );
    assert.equal(roundtrips(), 2);
    assert.equal(refineRes.saved, 2);

    // Idempotent retry of refineTranslations -> 1 D1 roundtrip
    resetCounters();
    const retryRefineRes = await store.refineTranslations(
      owner,
      created.id,
      expectedRefine,
      groupsRefine,
    );
    assert.equal(roundtrips(), 1, "idempotent refineTranslations must execute in 1 D1 roundtrip");
    assert.equal(retryRefineRes.segments_revision, refineRes.segments_revision);
  } finally {
    sqlite.close();
  }
});

test("consolidated D1 batches preserve 404, 409, and 400 equivalence across missing, soft-deleted, stale, and invalid inputs", async () => {
  let totalQueries = 0;
  let batchCount = 0;
  let batchedStmts = 0;
  const resetCounters = () => {
    totalQueries = 0;
    batchCount = 0;
    batchedStmts = 0;
  };
  const roundtrips = () => totalQueries - batchedStmts + batchCount;

  const sqlite = await createMigratedDb(
    () => {
      totalQueries += 1;
    },
    (stmts) => {
      batchCount += 1;
      batchedStmts += stmts.length;
    },
  );
  const owner = "owner-equiv";
  const otherOwner = "owner-other";

  try {
    const active = await store.createClassroom(owner, "Active Class");
    const trashed = await store.createClassroom(owner, "Trashed Class");
    await store.deleteClassroom(owner, trashed.id, trashed.revision);
    const missingId = crypto.randomUUID();

    // 404 on missing AND soft-deleted classrooms across all consolidated operations
    for (const targetId of [missingId, trashed.id]) {
      await assert.rejects(
        () => store.readAnalyses(owner, targetId),
        (err) => err?.status === 404 && err?.message === "未找到课堂。",
      );
      await assert.rejects(
        () => store.readClassroomNotesWithAnalyses(owner, targetId),
        (err) => err?.status === 404 && err?.message === "未找到课堂。",
      );
      await assert.rejects(
        () => store.saveNotes(owner, targetId, "nope", 0),
        (err) => err?.status === 404 && err?.message === "未找到课堂。",
      );
      await assert.rejects(
        () => store.saveSpeakerLabels(owner, targetId, { S1: "Alice" }, 0),
        (err) => err?.status === 404 && err?.message === "未找到课堂。",
      );
      await assert.rejects(
        () =>
          store.saveAnalysis(
            owner,
            targetId,
            crypto.randomUUID(),
            "Title",
            "Body",
          ),
        (err) => err?.status === 404 && err?.message === "未找到课堂。",
      );
      await assert.rejects(
        () => store.saveSegments(owner, targetId, []),
        (err) => err?.status === 404 && err?.message === "未找到课堂。",
      );
      await assert.rejects(
        () =>
          store.saveSegments(owner, targetId, [
            { id: crypto.randomUUID(), offset_ms: 0, english: "Hi", chinese: "你好" },
          ]),
        (err) => err?.status === 404 && err?.message === "未找到课堂。",
      );
      const g1 = crypto.randomUUID();
      const g2 = crypto.randomUUID();
      await assert.rejects(
        () =>
          store.saveSegments(owner, targetId, [
            {
              id: g1,
              offset_ms: 0,
              english: "A",
              chinese: "甲乙",
              translation_group: [g1, g2],
            },
            { id: g2, offset_ms: 1000, english: "B", chinese: "" },
          ]),
        (err) => err?.status === 404 && err?.message === "未找到课堂。",
      );
      await assert.rejects(
        () =>
          store.refineTranslations(
            owner,
            targetId,
            [{ id: g1, english: "A", chinese: "甲", translation_group: [] }],
            [{ ids: [g1], translation: "甲改" }],
          ),
        (err) => err?.status === 404 && err?.message === "未找到课堂。",
      );
    }

    // 409 on stale revision for saveNotes without mutating FTS
    const n1 = await store.saveNotes(owner, active.id, "Version 1 notes", active.revision);
    await assert.rejects(
      () => store.saveNotes(owner, active.id, "Stale overwrite", active.revision),
      (err) =>
        err?.status === 409 &&
        err?.message === "笔记已在其他窗口更新，请复制当前草稿后重新加载课堂。",
    );
    const ftsAfterStale = sqlite
      .prepare(
        "SELECT content FROM classroom_search_fts WHERE owner=? AND classroom_id=? AND source_type='notes'",
      )
      .get(owner, active.id);
    assert.equal(ftsAfterStale?.content, "Version 1 notes");

    // 409 on stale speaker_labels_revision for saveSpeakerLabels
    await store.saveSpeakerLabels(owner, active.id, { S1: "Alice" }, n1.speaker_labels_revision ?? 0);
    await assert.rejects(
      () => store.saveSpeakerLabels(owner, active.id, { S1: "Bob" }, 0),
      (err) =>
        err?.status === 409 &&
        err?.message === "课堂已在其他窗口更新，请刷新后重试。",
    );

    // 400 on invalid speaker labels (validated in memory with 0 D1 roundtrips)
    resetCounters();
    await assert.rejects(
      () => store.saveSpeakerLabels(owner, active.id, { "bad key!": "Alice" }, 1),
      (err) => err?.status === 400 && err?.message === "发言人标识无效。",
    );
    assert.equal(roundtrips(), 0, "invalid speaker key must fail before querying D1");

    const tooManyLabels = Object.fromEntries(
      Array.from({ length: 51 }, (_, i) => [`S${i + 1}`, `Speaker ${i + 1}`]),
    );
    resetCounters();
    await assert.rejects(
      () => store.saveSpeakerLabels(owner, active.id, tooManyLabels, 1),
      (err) => err?.status === 400 && err?.message === "发言人标签数量超出上限。",
    );
    assert.equal(roundtrips(), 0, "excess speaker labels must fail before querying D1");

    // 409 on saveAnalysis conflicting request_id (same classroom different content + cross-owner) + idempotent replay
    const sharedReqId = crypto.randomUUID();
    const a1 = await store.saveAnalysis(owner, active.id, sharedReqId, "T1", "Body 1");
    const a1Replay = await store.saveAnalysis(owner, active.id, sharedReqId, "T1", "Body 1");
    assert.deepEqual(a1Replay, a1);
    await assert.rejects(
      () => store.saveAnalysis(owner, active.id, sharedReqId, "T1", "Body 2"),
      (err) =>
        err?.status === 409 &&
        err?.message === "该 request_id 已用于其他内容。",
    );
    const otherClass = await store.createClassroom(otherOwner, "Other Owner Class");
    await assert.rejects(
      () => store.saveAnalysis(otherOwner, otherClass.id, sharedReqId, "T1", "Body 1"),
      (err) =>
        err?.status === 409 &&
        err?.message === "操作标识冲突，请使用新的 request_id。",
    );

    // 400 on non-adjacent refinement segments in 1 D1 roundtrip
    const r1 = crypto.randomUUID();
    const r2 = crypto.randomUUID();
    const r3 = crypto.randomUUID();
    await store.saveSegments(owner, active.id, [
      { id: r1, offset_ms: 0, english: "One", chinese: "一" },
      { id: r2, offset_ms: 1000, english: "Two", chinese: "二" },
      { id: r3, offset_ms: 2000, english: "Three", chinese: "三" },
    ]);
    resetCounters();
    await assert.rejects(
      () =>
        store.refineTranslations(
          owner,
          active.id,
          [
            { id: r1, english: "One", chinese: "一", translation_group: [] },
            { id: r3, english: "Three", chinese: "三", translation_group: [] },
          ],
          [{ ids: [r1, r3], translation: "一三" }],
        ),
      (err) => err?.status === 400 && err?.message === "只能整理相邻原文片段。",
    );
    assert.equal(roundtrips(), 1, "non-adjacent refineTranslations must reject after 1 D1 roundtrip");
  } finally {
    sqlite.close();
  }
});

test("consolidated D1 batches fall back cleanly when FTS tables or newer columns are absent", async () => {
  const files = await migrationFiles();
  const owner = "owner-fallback";

  // 1. Missing FTS tables (pre-0008 DB: 0000..0007) -> saveNotes and saveAnalysis still succeed
  {
    const sqlite = new DatabaseSync(":memory:");
    for (const f of files.filter((x) => x.name < "0008_")) {
      await execMigration(sqlite, f.fullPath);
    }
    activeDb = createD1Adapter(sqlite);
    try {
      const c = await store.createClassroom(owner, "Pre-0008 Class");
      const savedNotes = await store.saveNotes(owner, c.id, "Legacy notes", c.revision);
      assert.equal(savedNotes.notes, "Legacy notes");
      assert.equal(savedNotes.revision, c.revision + 1);

      const reqId = crypto.randomUUID();
      const analysis = await store.saveAnalysis(owner, c.id, reqId, "Legacy Sum", "Content");
      assert.equal(analysis.id, reqId);
      assert.equal(analysis.title, "Legacy Sum");

      const notesBundle = await store.readClassroomNotesWithAnalyses(owner, c.id);
      assert.equal(notesBundle.notes, "Legacy notes");
      assert.equal(notesBundle.analyses.length, 1);

      // refineTranslations on pre-0011 DB (no speaker column)
      const seg1 = crypto.randomUUID();
      const seg2 = crypto.randomUUID();
      await store.saveSegments(owner, c.id, [
        { id: seg1, offset_ms: 0, english: "Hello", chinese: "你好" },
        { id: seg2, offset_ms: 1000, english: "World", chinese: "世界" },
      ]);
      const refined = await store.refineTranslations(
        owner,
        c.id,
        [
          { id: seg1, english: "Hello", chinese: "你好", translation_group: [] },
          { id: seg2, english: "World", chinese: "世界", translation_group: [] },
        ],
        [{ ids: [seg1, seg2], translation: "你好世界" }],
      );
      assert.equal(refined.saved, 2);
    } finally {
      sqlite.close();
    }
  }

  // 2. DB with speaker_labels (0011) but without speaker_labels_revision (0013) or folders (0015)
  {
    const sqlite = new DatabaseSync(":memory:");
    for (const f of files.filter((x) => x.name < "0013_")) {
      await execMigration(sqlite, f.fullPath);
    }
    activeDb = createD1Adapter(sqlite);
    try {
      const c = await store.createClassroom(owner, "Pre-0013 Class");
      const updated = await store.saveSpeakerLabels(owner, c.id, { S1: "Lecturer" }, 0);
      assert.deepEqual(updated.speaker_labels, { S1: "Lecturer" });
      assert.equal(updated.speaker_labels_revision, undefined);

      const savedNotes = await store.saveNotes(owner, c.id, "Pre-0013 notes", c.revision);
      assert.equal(savedNotes.notes, "Pre-0013 notes");
      assert.deepEqual(savedNotes.speaker_labels, { S1: "Lecturer" });
    } finally {
      sqlite.close();
    }
  }
});

