import { db, HttpError } from "./server";
import type {
  Classroom,
  ClassroomRecord,
  Segment,
  Analysis,
} from "./classroom-types";
import { validateGroups, type TranslationGroup } from "./semantic-translation";
import type { TranslationSnapshot } from "./fast-translation";
export async function managedClassrooms(
  owner: string,
  trash: boolean,
  query: string,
  offset: number,
) {
  const hasQuery = query.length > 0;
  const filter = hasQuery
    ? `owner=? AND deleted_at IS ${trash ? "NOT " : ""}NULL AND title LIKE ? ESCAPE '\\'`
    : `owner=? AND deleted_at IS ${trash ? "NOT " : ""}NULL`;
  const filterParams = hasQuery
    ? [owner, "%" + query.replace(/[\\%_]/g, "\\$&") + "%"]
    : [owner];
  const d1 = db();
  const countStmt = d1
    .prepare(`SELECT COUNT(*) AS n FROM classrooms WHERE ${filter}`)
    .bind(...filterParams);
  const pageStmt = d1
    .prepare(
      `WITH page AS (
        SELECT id,owner,title,created_at,revision,deleted_at,(length(notes)>0) AS has_notes
        FROM classrooms
        WHERE ${filter}
        ORDER BY ${trash ? "deleted_at" : "created_at"} DESC,id DESC
        LIMIT 30 OFFSET ?
      )
      SELECT id,title,created_at,revision,deleted_at,has_notes,
        (SELECT COUNT(*) FROM segments WHERE owner=page.owner AND classroom_id=page.id) AS segment_count,
        (SELECT COUNT(*) FROM analyses WHERE owner=page.owner AND classroom_id=page.id) AS analysis_count,
        (SELECT substr(english,1,220) FROM segments WHERE owner=page.owner AND classroom_id=page.id ORDER BY seq LIMIT 1) AS excerpt
      FROM page`,
    )
    .bind(...filterParams, offset);
  const [totalResult, rowsResult] = await d1.batch([countStmt, pageStmt]);
  const total = (totalResult.results[0] as { n: number } | undefined)?.n || 0;
  const classrooms = rowsResult.results as ClassroomRecord[];
  return {
    classrooms,
    total,
    nextOffset:
      offset + classrooms.length < total ? offset + classrooms.length : null,
  };
}
export async function renameClassroom(
  owner: string,
  id: string,
  title: string,
  revision: number,
) {
  await classroom(owner, id);
  const result = await db()
    .prepare(
      "UPDATE classrooms SET title=?,revision=revision+1 WHERE id=? AND owner=? AND deleted_at IS NULL AND revision=?",
    )
    .bind(title, id, owner, revision)
    .run();
  if (!result.meta.changes)
    throw new HttpError(409, "课堂已在其他窗口更新，请刷新后重试。");
  return classroom(owner, id);
}
export async function deleteClassroom(
  owner: string,
  id: string,
  revision: number,
) {
  await classroom(owner, id);
  const result = await db()
    .prepare(
      "UPDATE classrooms SET deleted_at=?,revision=revision+1 WHERE id=? AND owner=? AND deleted_at IS NULL AND revision=?",
    )
    .bind(new Date().toISOString(), id, owner, revision)
    .run();
  if (!result.meta.changes)
    throw new HttpError(409, "课堂已在其他窗口更新，请刷新后重试。");
  return { deleted: true };
}
export async function restoreClassroom(owner: string, id: string) {
  const result = await db()
    .prepare(
      "UPDATE classrooms SET deleted_at=NULL,revision=revision+1 WHERE id=? AND owner=? AND deleted_at IS NOT NULL",
    )
    .bind(id, owner)
    .run();
  if (!result.meta.changes) throw new HttpError(404, "回收站中未找到课堂。");
  return classroom(owner, id);
}
export async function listClassrooms(owner: string) {
  return (
    await db()
      .prepare(
        "SELECT id,title,created_at,revision FROM classrooms WHERE owner=? AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 100",
      )
      .bind(owner)
      .all()
  ).results;
}
export async function classroom(owner: string, id: string) {
  const row = await db()
    .prepare(
      "SELECT id,title,created_at,notes,revision FROM classrooms WHERE id=? AND owner=? AND deleted_at IS NULL",
    )
    .bind(id, owner)
    .first<Classroom>();
  if (!row) throw new HttpError(404, "未找到课堂。");
  return row;
}
export async function createClassroom(owner: string, title: string) {
  const row = {
    id: crypto.randomUUID(),
    title,
    created_at: new Date().toISOString(),
    notes: "",
    revision: 0,
  };
  await db()
    .prepare(
      "INSERT INTO classrooms(id,owner,title,created_at) VALUES (?,?,?,?)",
    )
    .bind(row.id, owner, title, row.created_at)
    .run();
  return row;
}
type RawSegment = Omit<Segment, "translation_group"> & {
  translation_group: string | string[];
};
const ANALYSES_LIMIT = 100;
const MAX_TRANSLATION_GROUP_SIZE = 20;

function parseSegmentRow(s: RawSegment): Segment {
  return {
    ...s,
    translation_group:
      typeof s.translation_group === "string"
        ? (JSON.parse(s.translation_group) as string[])
        : s.translation_group,
  };
}

function trailingGroupRemainder(segments: Segment[]): string[] {
  const minIndex = Math.max(0, segments.length - MAX_TRANSLATION_GROUP_SIZE);
  for (let i = segments.length - 1; i >= minIndex; i--) {
    const row = segments[i];
    const ids = row.translation_group;
    if (!ids?.length) continue;
    const coveredCount = segments.length - i;
    if (ids[0] === row.id && ids.length > coveredCount) {
      let matches = true;
      for (let k = 0; k < coveredCount; k++) {
        if (segments[i + k].id !== ids[k]) {
          matches = false;
          break;
        }
      }
      if (matches) {
        return ids.slice(coveredCount, MAX_TRANSLATION_GROUP_SIZE);
      }
    }
    break;
  }
  return [];
}

export async function readClassroom(
  owner: string,
  id: string,
  cursor = 0,
  limit = 100,
  includeMeta = true,
) {
  const d1 = db();
  const segmentsStmt =
    limit > 0
      ? d1
          .prepare(
            "SELECT seq,id,offset_ms,english,chinese,translation_group FROM segments WHERE classroom_id=? AND owner=? AND seq>? ORDER BY seq LIMIT ?",
          )
          .bind(id, owner, cursor, limit + 1)
      : null;

  let c: Classroom | undefined;
  let analyses: Analysis[] | undefined;
  let segRows: RawSegment[] = [];

  if (includeMeta) {
    const classroomStmt = d1
      .prepare(
        "SELECT id,title,created_at,notes,revision FROM classrooms WHERE id=? AND owner=? AND deleted_at IS NULL",
      )
      .bind(id, owner);
    const analysesStmt = d1
      .prepare(
        "SELECT id,classroom_id,title,content,created_at FROM analyses WHERE classroom_id=? AND owner=? ORDER BY created_at DESC, rowid DESC LIMIT ?",
      )
      .bind(id, owner, ANALYSES_LIMIT);
    const batch = segmentsStmt
      ? await d1.batch([classroomStmt, segmentsStmt, analysesStmt])
      : await d1.batch([classroomStmt, analysesStmt]);
    c = batch[0].results[0] as Classroom | undefined;
    if (!c) throw new HttpError(404, "未找到课堂。");
    if (segmentsStmt) {
      segRows = batch[1].results as RawSegment[];
      analyses = batch[2].results as Analysis[];
    } else {
      analyses = batch[1].results as Analysis[];
    }
  } else {
    const existsStmt = d1
      .prepare(
        "SELECT 1 AS ok FROM classrooms WHERE id=? AND owner=? AND deleted_at IS NULL",
      )
      .bind(id, owner);
    const batch = segmentsStmt
      ? await d1.batch([existsStmt, segmentsStmt])
      : await d1.batch([existsStmt]);
    if (!batch[0].results[0]) throw new HttpError(404, "未找到课堂。");
    if (segmentsStmt) {
      segRows = batch[1].results as RawSegment[];
    }
  }

  let more = limit > 0 && segRows.length > limit;
  const items = limit > 0 ? segRows.slice(0, limit) : [];
  const segments: Segment[] = items.map(parseSegmentRow);
  if (more && segments.length > 0) {
    const remainder = trailingGroupRemainder(segments);
    if (remainder.length > 0) {
      const lastSeq = segments[segments.length - 1].seq!;
      const extraRows = (
        await d1
          .prepare(
            "SELECT seq,id,offset_ms,english,chinese,translation_group FROM segments WHERE classroom_id=? AND owner=? AND seq>? ORDER BY seq LIMIT ?",
          )
          .bind(id, owner, lastSeq, remainder.length + 1)
          .all<RawSegment>()
      ).results;
      let matched = 0;
      while (
        matched < remainder.length &&
        extraRows[matched]?.id === remainder[matched]
      ) {
        segments.push(parseSegmentRow(extraRows[matched]));
        matched++;
      }
      more = extraRows.length > matched;
    }
  }
  const nextCursor = more ? segments[segments.length - 1].seq! : null;

  if (includeMeta) {
    return {
      classroom: c!,
      segments,
      analyses: analyses!,
      nextCursor,
    };
  }
  return {
    segments,
    nextCursor,
  };
}
export async function readClassroomPoll(
  owner: string,
  id: string,
  known: {
    revision: number;
    analysisCount: number;
    latestAnalysisId: string;
  },
) {
  const meta = await db()
    .prepare(
      `SELECT revision,
        (SELECT COUNT(*) FROM (SELECT 1 FROM analyses WHERE classroom_id=? AND owner=? LIMIT ?)) AS analysis_count,
        (SELECT id FROM analyses WHERE classroom_id=c.id AND owner=c.owner ORDER BY created_at DESC, rowid DESC LIMIT 1) AS latest_analysis_id
      FROM classrooms AS c WHERE c.id=? AND c.owner=? AND c.deleted_at IS NULL`,
    )
    .bind(id, owner, ANALYSES_LIMIT, id, owner)
    .first<{
      revision: number;
      analysis_count: number;
      latest_analysis_id: string | null;
    }>();
  if (!meta) throw new HttpError(404, "未找到课堂。");
  if (
    meta.revision === known.revision &&
    meta.analysis_count === known.analysisCount &&
    (meta.latest_analysis_id ?? "") === known.latestAnalysisId
  )
    return { unchanged: true as const };
  return readClassroom(owner, id, 0, 0);
}
export async function readAnalyses(owner: string, id: string) {
  await classroom(owner, id);
  return analysesFor(owner, id);
}
async function analysesFor(owner: string, id: string) {
  return (
    await db()
      .prepare(
        "SELECT id,classroom_id,title,content,created_at FROM analyses WHERE classroom_id=? AND owner=? ORDER BY created_at DESC, rowid DESC LIMIT ?",
      )
      .bind(id, owner, ANALYSES_LIMIT)
      .all<Analysis>()
  ).results;
}
export async function saveNotes(
  owner: string,
  id: string,
  notes: string,
  revision: number,
) {
  await classroom(owner, id);
  const result = await db()
    .prepare(
      "UPDATE classrooms SET notes=?,revision=revision+1 WHERE id=? AND owner=? AND revision=? AND deleted_at IS NULL",
    )
    .bind(notes, id, owner, revision)
    .run();
  if (!result.meta.changes)
    throw new HttpError(
      409,
      "笔记已在其他窗口更新，请复制当前草稿后重新加载课堂。",
    );
  return classroom(owner, id);
}
export async function saveSegments(owner: string, id: string, rows: Segment[]) {
  await classroom(owner, id);
  if (!rows.length) return { saved: 0 };
  await db()
    .prepare(
      `INSERT INTO segments(id,classroom_id,owner,offset_ms,english,chinese)
      SELECT
        json_extract(value,'$.id'),
        ?,
        ?,
        json_extract(value,'$.offset_ms'),
        json_extract(value,'$.english'),
        json_extract(value,'$.chinese')
      FROM json_each(?)
      WHERE true
      ON CONFLICT(id) DO UPDATE SET
        chinese=CASE
          WHEN excluded.chinese<>'' AND segments.translation_group='[]' AND segments.translation_anchor_id IS NULL
          THEN excluded.chinese
          ELSE segments.chinese
        END
      WHERE segments.owner=excluded.owner AND segments.classroom_id=excluded.classroom_id`,
    )
    .bind(
      id,
      owner,
      JSON.stringify(
        rows.map((s) => ({
          id: s.id,
          offset_ms: s.offset_ms,
          english: s.english,
          chinese: s.translation_group?.length ? "" : s.chinese,
        })),
      ),
    )
    .run();
  const grouped = rows.filter((row) => row.translation_group?.length);
  if (!grouped.length) return { saved: rows.length };
  const claimed = new Set<string>();
  for (const s of grouped) {
    const ids = s.translation_group!;
    if (
      ids[0] !== s.id ||
      !s.chinese.trim() ||
      new Set(ids).size !== ids.length ||
      ids.some((source) => claimed.has(source))
    )
      throw new HttpError(400, "翻译分组无效。");
    ids.forEach((source) => claimed.add(source));
  }
  const sources = await db()
    .prepare(
      "SELECT id,seq FROM segments WHERE +classroom_id=? AND owner=? AND id IN (SELECT value FROM json_each(?)) ORDER BY seq",
    )
    .bind(id, owner, JSON.stringify([...claimed]))
    .all<{ id: string; seq: number }>();
  const byId = new Map(
    sources.results.map((source) => [source.id, source.seq]),
  );
  const ranges: { min: number; max: number; count: number }[] = [];
  const memberUpdates: {
    id: string;
    anchor_id: string;
    is_anchor: number;
    chinese: string | null;
    translation_group: string | null;
  }[] = [];
  for (const s of grouped) {
    const ids = s.translation_group!;
    let prevSeq = -Infinity;
    for (const memberId of ids) {
      const seq = byId.get(memberId);
      if (seq === undefined || seq <= prevSeq)
        throw new HttpError(409, "原文尚未全部同步，翻译分组将稍后重试。");
      prevSeq = seq;
    }
    if (ids.length > 1) {
      ranges.push({
        min: byId.get(ids[0])!,
        max: byId.get(ids.at(-1)!)!,
        count: ids.length,
      });
    }
    const groupJson = JSON.stringify(ids);
    memberUpdates.push({
      id: s.id,
      anchor_id: s.id,
      is_anchor: 1,
      chinese: s.chinese,
      translation_group: groupJson,
    });
    for (const memberId of ids.slice(1)) {
      memberUpdates.push({
        id: memberId,
        anchor_id: s.id,
        is_anchor: 0,
        chinese: null,
        translation_group: null,
      });
    }
  }
  if (ranges.length) {
    const nonAdjacent = await db()
      .prepare(
        `SELECT 1 FROM json_each(?) AS r
        WHERE (
          SELECT COUNT(*) FROM segments
          WHERE classroom_id=? AND owner=?
            AND seq BETWEEN json_extract(r.value,'$.min') AND json_extract(r.value,'$.max')
        )<>json_extract(r.value,'$.count')
        LIMIT 1`,
      )
      .bind(JSON.stringify(ranges), id, owner)
      .first<{ 1: number }>();
    if (nonAdjacent)
      throw new HttpError(400, "翻译只能合并相邻原文片段。");
  }
  const result = await db()
    .prepare(
      `WITH updates AS (
        SELECT
          json_extract(value,'$.id') AS id,
          json_extract(value,'$.anchor_id') AS anchor_id,
          json_extract(value,'$.is_anchor') AS is_anchor,
          json_extract(value,'$.chinese') AS chinese,
          json_extract(value,'$.translation_group') AS translation_group
        FROM json_each(?)
      ),
      permitted AS MATERIALIZED (
        SELECT 1 FROM classrooms WHERE id=? AND owner=? AND deleted_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM updates AS u LEFT JOIN segments AS s
          ON s.id=u.id AND s.classroom_id=? AND s.owner=?
          WHERE s.id IS NULL
            OR (
              s.translation_anchor_id IS NOT NULL
              AND s.translation_anchor_id<>u.anchor_id
            )
            OR (
              u.is_anchor=1
              AND s.translation_group<>'[]'
              AND s.translation_group<>u.translation_group
            )
            OR (
              u.is_anchor=0
              AND s.translation_group<>'[]'
            )
        )
      )
      UPDATE segments SET
        chinese=COALESCE(u.chinese, segments.chinese),
        translation_group=COALESCE(u.translation_group, segments.translation_group),
        translation_anchor_id=u.anchor_id
      FROM updates AS u
      WHERE segments.id=u.id AND +segments.classroom_id=? AND segments.owner=?
        AND EXISTS (SELECT 1 FROM permitted)`,
    )
    .bind(
      JSON.stringify(memberUpdates),
      id,
      owner,
      id,
      owner,
      id,
      owner,
    )
    .run();
  if (result.meta.changes !== memberUpdates.length)
    throw new HttpError(409, "原文已属于其他翻译分组，请重新加载课堂。");
  return { saved: rows.length };
}
/** Atomically replace a whole translated window only if its previous contents still match. */
export async function refineTranslations(
  owner: string,
  id: string,
  expected: TranslationSnapshot[],
  groups: TranslationGroup[],
) {
  await classroom(owner, id);
  const ids = expected.map((r) => r.id);
  if (
    new Set(ids).size !== ids.length ||
    expected.some((r) =>
      (r.translation_group || []).some((source) => !ids.includes(source)),
    )
  )
    throw new HttpError(400, "整理必须包含完整的相邻翻译分组。");
  try {
    validateGroups(
      expected.map((r) => ({ id: r.id, text: "" })),
      groups,
      true,
    );
  } catch {
    throw new HttpError(400, "整理结果遗漏或重复了原文。");
  }
  const placeholders = ids.map(() => "?").join(",");
  const sources = await db()
    .prepare(
      `SELECT id,seq,chinese,translation_group,translation_anchor_id FROM segments WHERE +classroom_id=? AND owner=? AND id IN (${placeholders}) ORDER BY seq`,
    )
    .bind(id, owner, ...ids)
    .all<{
      id: string;
      seq: number;
      chinese: string;
      translation_group: string;
      translation_anchor_id: string | null;
    }>();
  if (
    sources.results.length !== ids.length ||
    sources.results.some((r, i) => r.id !== ids[i])
  )
    throw new HttpError(409, "原文尚未同步或已更新，请重试整理。");
  const between = await db()
    .prepare(
      "SELECT COUNT(*) AS n FROM segments WHERE classroom_id=? AND owner=? AND seq BETWEEN ? AND ?",
    )
    .bind(id, owner, sources.results[0].seq, sources.results.at(-1)!.seq)
    .first<{ n: number }>();
  if (between?.n !== ids.length)
    throw new HttpError(400, "只能整理相邻原文片段。");
  const anchors = new Map(groups.map((g) => [g.ids[0], g]));
  const anchorOf = new Map<string, string>();
  for (const g of groups) {
    for (const memberId of g.ids) anchorOf.set(memberId, g.ids[0]);
  }
  const desired = ids.map((source) => ({
    id: source,
    chinese: anchors.get(source)?.translation || "",
    translation_group: anchors.get(source)?.ids || [],
    translation_anchor_id: anchorOf.get(source) ?? null,
  }));
  if (
    sources.results.every(
      (r, i) =>
        r.chinese === desired[i].chinese &&
        r.translation_group === JSON.stringify(desired[i].translation_group) &&
        r.translation_anchor_id === desired[i].translation_anchor_id,
    )
  )
    return { saved: ids.length }; // A successful save whose response was lost may be retried.
  const result = await db()
    .prepare(
      `
    WITH expected AS (
      SELECT
        json_extract(value,'$.id') AS id,
        json_extract(value,'$.chinese') AS chinese,
        json_extract(value,'$.translation_group') AS translation_group
      FROM json_each(?)
    ),
    desired AS (
      SELECT
        json_extract(value,'$.id') AS id,
        json_extract(value,'$.chinese') AS chinese,
        json_extract(value,'$.translation_group') AS translation_group,
        json_extract(value,'$.translation_anchor_id') AS translation_anchor_id
      FROM json_each(?)
    ),
    permitted AS MATERIALIZED (
      SELECT 1 FROM classrooms WHERE id=? AND owner=? AND deleted_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM expected AS e LEFT JOIN segments AS s
        ON s.id=e.id AND s.classroom_id=? AND s.owner=?
        WHERE s.id IS NULL OR s.chinese<>e.chinese
        OR s.translation_group<>e.translation_group
        OR (
          s.translation_anchor_id IS NOT NULL
          AND s.translation_anchor_id NOT IN (SELECT id FROM expected)
        )
      )
    )
    UPDATE segments SET
      chinese=d.chinese,
      translation_group=d.translation_group,
      translation_anchor_id=d.translation_anchor_id
    FROM desired AS d
    WHERE segments.id=d.id AND +segments.classroom_id=? AND segments.owner=?
    AND EXISTS (SELECT 1 FROM permitted)
  `,
    )
    .bind(
      JSON.stringify(
        expected.map((r) => ({
          ...r,
          translation_group: r.translation_group || [],
        })),
      ),
      JSON.stringify(desired),
      id,
      owner,
      id,
      owner,
      id,
      owner,
    )
    .run();
  if (result.meta.changes !== ids.length)
    throw new HttpError(
      409,
      "译文已在其他窗口更新，保留当前译文，请重新载入课堂后整理。",
    );
  return { saved: ids.length };
}
export async function saveAnalysis(
  owner: string,
  id: string,
  requestId: string,
  title: string,
  content: string,
) {
  await classroom(owner, id);
  await db()
    .prepare(
      "INSERT INTO analyses(id,classroom_id,owner,title,content,created_at) VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING",
    )
    .bind(requestId, id, owner, title, content, new Date().toISOString())
    .run();
  const result = await db()
    .prepare(
      "SELECT id,classroom_id,title,content,created_at FROM analyses WHERE id=? AND owner=? AND classroom_id=?",
    )
    .bind(requestId, owner, id)
    .first<Analysis>();
  if (!result)
    throw new HttpError(409, "操作标识冲突，请使用新的 request_id。");
  if (result.content !== content || result.title !== title)
    throw new HttpError(409, "该 request_id 已用于其他内容。");
  return result;
}
