import assert from "node:assert/strict";
const base = process.env.TEST_URL || "http://127.0.0.1:5173";
const sign = await fetch(base + "/signin-with-chatgpt?return_to=/", {
  redirect: "manual",
});
const cookie = sign.headers.get("set-cookie")?.split(";")[0];
assert.ok(cookie, "Local preview sign-in cookie");
let checks = 0;
async function request(
  path,
  body,
  auth = true,
  method = body ? "POST" : "GET",
  extra = {},
) {
  const r = await fetch(base + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(auth ? { Cookie: cookie } : {}),
      ...extra,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data;
  const responseText = await r.text();
  try {
    data = JSON.parse(responseText);
  } catch {
    data = { unexpectedResponse: responseText.slice(0, 2000) };
  }
  return { status: r.status, data };
}
function check(v, message) {
  assert.ok(v, message);
  checks++;
  console.log("PASS " + message);
}
check(
  (await request("/api/classrooms", null, false)).status === 401,
  "anonymous classroom access denied",
);
check(
  (
    await request("/api/classrooms", null, false, "GET", {
      "oai-authenticated-user-id": "local_seedy",
    })
  ).status === 401,
  "spoofed identity headers rejected by preview boundary",
);
check(
  (
    await request("/api/classrooms", { title: "x" }, true, "POST", {
      Origin: "https://evil.example",
    })
  ).status === 403,
  "cross-origin writes denied",
);
check(
  (await request("/api/classrooms", { title: "" })).status === 400,
  "empty classroom rejected",
);
const created = await request("/api/classrooms", {
  title: "Integration test · disposable local fixture",
});
check(created.status === 201, "classroom creation");
const id = created.data.id;
const rows = Array.from({ length: 103 }, (_, i) => ({
  id: crypto.randomUUID(),
  offset_ms: i * 1000,
  english: "Test sentence " + i,
  chinese: "测试句 " + i,
  translation_group: [],
}));
const initialSegSave = await request("/api/classrooms/" + id + "/segments", {
  segments: [{ ...rows[0], chinese: "" }],
});
check(
  initialSegSave.status === 200 &&
    initialSegSave.data.saved === 1 &&
    initialSegSave.data.segments_revision === 1,
  "browser ungrouped raw fragment can be saved with an explicit empty group and returns segments_revision",
);
for (let i = 0; i < rows.length; i += 40)
  assert.equal(
    (
      await request("/api/classrooms/" + id + "/segments", {
        segments: rows.slice(i, i + 40),
      })
    ).status,
    200,
  );
const page = await request("/api/classrooms/" + id);
check(
  page.data.segments.length === 100 && page.data.nextCursor,
  "transcript pagination first page",
);
const tail = await request(
  "/api/classrooms/" + id + "?cursor=" + page.data.nextCursor,
);
check(
  tail.data.segments.length === 3 &&
    tail.data.nextCursor === null &&
    !!tail.data.classroom &&
    Array.isArray(tail.data.analyses),
  "transcript pagination tail",
);
const tailNoMeta = await request(
  "/api/classrooms/" + id + "?cursor=" + page.data.nextCursor + "&meta=0",
);
check(
  tailNoMeta.status === 200 &&
    tailNoMeta.data.segments.length === 3 &&
    tailNoMeta.data.nextCursor === null &&
    !("classroom" in tailNoMeta.data) &&
    !("analyses" in tailNoMeta.data),
  "transcript pagination tail with meta=0 omits classroom and analyses",
);
check(
  (await request("/api/classrooms/" + crypto.randomUUID() + "?cursor=0&meta=0"))
    .status === 404,
  "unknown classroom with meta=0 returns 404",
);
const largePage = await request(
  "/api/classrooms/" + id + "?cursor=0&limit=1000",
);
check(
  largePage.status === 200 &&
    largePage.data.segments.length === 103 &&
    largePage.data.nextCursor === null,
  "transcript pagination with limit=1000 returns all 103 segments in one request",
);
for (const badLimit of ["0", "1001", "abc"]) {
  check(
    (await request("/api/classrooms/" + id + "?cursor=0&limit=" + badLimit))
      .status === 400,
    "invalid limit=" + badLimit + " rejected with 400",
  );
}
await request("/api/classrooms/" + id + "/segments", {
  segments: [{ ...rows[0], chinese: "修订翻译" }],
});
const again = await request("/api/classrooms/" + id);
check(
  again.data.segments.length === 100 &&
    again.data.segments[0].chinese === "修订翻译",
  "segment retry is idempotent and translation updates",
);
const note = await request(
  "/api/classrooms/" + id,
  { notes: "My own notes", revision: 0 },
  true,
  "PATCH",
);
check(
  note.status === 200 && note.data.revision === 1,
  "notes saved with revision",
);
check(
  (
    await request(
      "/api/classrooms/" + id,
      { notes: "Stale content", revision: 0 },
      true,
      "PATCH",
    )
  ).status === 409,
  "stale notes cannot overwrite newer content",
);
let rpcId = 0;
const rpc = (method, params = {}, auth = true) =>
  request("/mcp", { jsonrpc: "2.0", id: ++rpcId, method, params }, auth);
check(
  (await rpc("initialize", { protocolVersion: "2025-06-18" })).data.result
    .serverInfo.name === "lectureflow",
  "MCP initialize",
);
const discovery = await rpc("tools/list");
check(
  discovery.data.result.tools.length === 4 &&
    !JSON.stringify(discovery).includes("My own notes"),
  "MCP discovery exposes tools without private notes",
);
check(
  (await rpc("tools/call", { name: "list_classrooms", arguments: {} }, false))
    .status === 401,
  "MCP data requires authentication",
);
const called = await rpc("tools/call", {
  name: "read_classroom",
  arguments: { classroom_id: id, limit: 2 },
});
check(
  JSON.parse(called.data.result.content[0].text).segments.length === 2,
  "MCP reads paginated classroom content",
);
const args = {
  classroom_id: id,
  request_id: crypto.randomUUID(),
  title: "Test analysis",
  content: "Summary grounded in [00:00] test sentence.",
};
const analysis = await rpc("tools/call", {
  name: "save_classroom_analysis",
  arguments: args,
});
check(!analysis.data.result.isError, "MCP saves analysis");
await rpc("tools/call", { name: "save_classroom_analysis", arguments: args });
const after = await request("/api/classrooms/" + id);
check(
  after.data.analyses.length === 1 &&
    after.data.classroom.notes === "My own notes",
  "analysis retry deduplicates and preserves user notes",
);
const lightweight = await request("/api/classrooms/" + id + "?segments=0");
check(
  lightweight.data.segments.length === 0 &&
    lightweight.data.nextCursor === null &&
    lightweight.data.classroom.revision === 1 &&
    lightweight.data.analyses.length === 1,
  "lightweight poll reads notes and analyses without downloading transcripts",
);
const grouped = await request("/api/classrooms/" + id + "/segments", {
  segments: [
    {
      ...rows[0],
      chinese: "语义完整的合并译文",
      translation_group: [rows[0].id, rows[1].id],
    },
  ],
});
check(
  grouped.status === 200 &&
    grouped.data.saved === 1 &&
    Number.isInteger(grouped.data.segments_revision) &&
    grouped.data.segments_revision > 0,
  "semantic translation group saved and returns segments_revision",
);
const groupedRead = await request("/api/classrooms/" + id);
check(
  groupedRead.data.segments[0].english === rows[0].english &&
    groupedRead.data.segments[1].english === rows[1].english &&
    groupedRead.data.segments[0].translation_group.length === 2 &&
    groupedRead.data.segments[0].chinese === "语义完整的合并译文",
  "grouping survives reload without altering original English fragments",
);
check(
  (
    await request("/api/classrooms/" + id + "/segments", {
      segments: [{ ...rows[1], translation_group: [rows[1].id, rows[2].id] }],
    })
  ).status === 409,
  "overlapping semantic groups rejected",
);
check(
  (
    await request("/api/classrooms/" + id + "/segments", {
      segments: [{ ...rows[3], translation_group: [rows[3].id, rows[5].id] }],
    })
  ).status === 400,
  "nonadjacent semantic groups rejected",
);
check(
  (
    await request("/api/classrooms/" + id + "/segments", {
      segments: [
        { ...rows[4], translation_group: [rows[4].id, crypto.randomUUID()] },
      ],
    })
  ).status === 409,
  "unknown group sources reveal no private data",
);
check(
  (
    await request("/api/classrooms/" + id + "/segments", {
      segments: [
        {
          ...rows[99],
          translation_group: rows.slice(99, 102).map((s) => s.id),
        },
      ],
    })
  ).status === 200,
  "translation group can span transcript pages",
);
const pagedGroup = await rpc("tools/call", {
  name: "read_classroom",
  arguments: { classroom_id: id },
});
check(
  JSON.parse(pagedGroup.data.result.content[0].text).segments[99]
    .translation_group.length === 3,
  "MCP retains cross-page source references for full lecture analysis",
);
check(
  (
    await request(
      "/api/translate/segments",
      { fragments: [{ id: rows[0].id, text: "Hello" }] },
      false,
    )
  ).status === 401,
  "semantic translation endpoint requires authentication",
);
check(
  (
    await request("/api/translate/segments", {
      fragments: [
        { id: rows[0].id, text: "x" },
        { id: rows[0].id, text: "y" },
      ],
    })
  ).status === 400,
  "duplicate translation fragments rejected before provider call",
);
const invalid = await rpc("tools/call", {
  name: "save_classroom_analysis",
  arguments: { ...args, classroom_id: "bad" },
});
const refinementIds = rows.slice(40, 43).map((r) => r.id);
const refinementPath = "/api/classrooms/" + id + "/refine";
const refinementSnapshot = async () =>
  (await request("/api/classrooms/" + id)).data.segments
    .filter((r) => refinementIds.includes(r.id))
    .map((r) => ({
      id: r.id,
      english: r.english,
      chinese: r.chinese,
      translation_group: r.translation_group,
    }));
const initialSnapshot = await refinementSnapshot();
check(
  initialSnapshot.every(
    (r, i) =>
      r.chinese === rows[40 + i].chinese && r.translation_group.length === 0,
  ),
  "browser initial translations replace raw text and reload before post-editing",
);
const joined = {
  expected: initialSnapshot,
  groups: [
    { ids: refinementIds.slice(0, 2), translation: "合并并润色的第一句" },
    { ids: refinementIds.slice(2), translation: "第二句" },
  ],
};
check(
  (await request(refinementPath, joined, false)).status === 401,
  "post-edit saves require authentication",
);
check(
  (
    await request(refinementPath, joined, true, "POST", {
      Origin: "https://evil.example",
    })
  ).status === 403,
  "cross-origin post-edit rejected",
);
check(
  (
    await request(refinementPath, {
      ...joined,
      groups: [{ ids: [refinementIds[0]], translation: "遗漏" }],
    })
  ).status === 400,
  "post-edit must cover all original IDs without omissions",
);
const refineRes = await request(refinementPath, joined);
check(
  refineRes.status === 200 &&
    refineRes.data.saved === 3 &&
    Number.isInteger(refineRes.data.segments_revision) &&
    refineRes.data.segments_revision > grouped.data.segments_revision,
  "completed initial translations may be merged and polished atomically and return segments_revision",
);
const mergedSnapshot = await refinementSnapshot();
check(
  mergedSnapshot[0].chinese === "合并并润色的第一句" &&
    mergedSnapshot[0].translation_group.length === 2 &&
    mergedSnapshot[1].chinese === "",
  "post-edit stores text on anchors and clears covered drafts",
);
check(
  (await request(refinementPath, joined)).status === 200,
  "lost post-edit responses can be retried idempotently",
);
check(
  (
    await request(refinementPath, {
      ...joined,
      groups: [{ ids: refinementIds, translation: "过时结果" }],
    })
  ).status === 409,
  "stale post-edit snapshot cannot overwrite newer Chinese",
);
await request("/api/classrooms/" + id + "/segments", {
  segments: rows.slice(40, 42).map((r) => ({ ...r, chinese: "迟到的初译" })),
});
check(
  JSON.stringify(await refinementSnapshot()) === JSON.stringify(mergedSnapshot),
  "late initial saves cannot overwrite polished anchors or their covered sources",
);
const split = {
  expected: mergedSnapshot,
  groups: [
    { ids: [refinementIds[0]], translation: "独立第一句" },
    { ids: refinementIds.slice(1), translation: "重新拼接的第二句" },
  ],
};
check(
  (await request(refinementPath, split)).status === 200,
  "whole previous groups may be split and rejoined",
);
const splitSnapshot = await refinementSnapshot();
check(
  (
    await request(refinementPath, {
      expected: splitSnapshot.slice(0, 2),
      groups: [{ ids: refinementIds.slice(0, 2), translation: "半个已有分组" }],
    })
  ).status === 400,
  "partial existing groups cannot be edited",
);
check(
  (
    await request(refinementPath, {
      expected: [splitSnapshot[0], splitSnapshot[2]],
      groups: [
        { ids: [refinementIds[0], refinementIds[2]], translation: "跳段" },
      ],
    })
  ).status === 400,
  "post-edit cannot cross a gap or omit a group source",
);
const race = await Promise.all(
  ["甲", "乙"].map((translation) =>
    request(refinementPath, {
      expected: splitSnapshot,
      groups: [{ ids: refinementIds, translation }],
    }),
  ),
);
check(
  race
    .map((r) => r.status)
    .sort()
    .join(",") === "200,409",
  "concurrent post-edits apply one complete result and reject stale competition",
);
const raced = await refinementSnapshot();
check(
  ["甲", "乙"].includes(raced[0].chinese) &&
    raced[0].translation_group.length === 3 &&
    !raced[1].chinese &&
    !raced[2].chinese,
  "concurrent refinement never leaves partially replaced groups",
);
const refinedRead = await request("/api/classrooms/" + id);
check(
  refinedRead.data.classroom.revision === 1 &&
    refinedRead.data.classroom.notes === "My own notes" &&
    refinedRead.data.segments
      .slice(40, 43)
      .every(
        (r, i) =>
          r.english === rows[40 + i].english &&
          r.offset_ms === rows[40 + i].offset_ms,
      ),
  "post-edit preserves original English, timestamps, notes and note revision",
);
check(
  (
    await request("/api/translate/segments", {
      fragments: refinementIds.map((id) => ({ id, text: "x" })),
      drafts: [
        {
          id: refinementIds[0],
          ids: [refinementIds[0]],
          translation: "遗漏的已译内容",
        },
      ],
    })
  ).status === 400,
  "post-edit provider input rejects incomplete draft coverage before calling a model",
);
check(
  (
    await request(refinementPath, {
      expected: [
        { id: crypto.randomUUID(), english: "", chinese: "", translation_group: [] },
      ],
      groups: [{ ids: [refinementIds[0]], translation: "x" }],
    })
  ).status === 400,
  "post-edit cannot invent unrelated source IDs",
);
check(
  invalid.data.result.isError,
  "invalid MCP tool arguments return tool error",
);
const mismatch = await rpc("tools/call", {
  name: "save_classroom_analysis",
  arguments: { ...args, content: "Different content" },
});
check(
  mismatch.data.result.isError,
  "idempotency key cannot silently accept different content",
);
const missing = await rpc("tools/call", {
  name: "read_classroom",
  arguments: { classroom_id: crypto.randomUUID() },
});
check(missing.data.result.isError, "unknown classroom returns no data");
check(
  (await request("/api/gemini/token", { model: "invalid/model" })).status ===
    400,
  "Gemini invalid input fails before network request",
);
const invalidTranslation = await request("/api/translate", { text: "" });
check(
  invalidTranslation.status === 400,
  "DeepSeek invalid input fails before network request" +
    (invalidTranslation.status === 400 ? "" : " (received " + invalidTranslation.status + ": " + JSON.stringify(invalidTranslation.data) + ")"),
);
const managed = await request("/api/classrooms?manage=1&q=Integration%20test");
check(
  managed.status === 200 &&
    managed.data.classrooms.some(
      (c) =>
        c.id === id &&
        c.segment_count === 103 &&
        c.analysis_count === 1 &&
        c.has_notes,
    ),
  "management lists owned classroom metadata and counts",
);
const beforeRename = (await request("/api/classrooms/" + id)).data;
check(
  (
    await request(
      "/api/classrooms/" + id,
      {
        title: "Managed record renamed",
        revision: beforeRename.classroom.revision,
      },
      true,
      "PUT",
    )
  ).status === 200,
  "classroom rename",
);
check(
  (
    await request(
      "/api/classrooms/" + id,
      { title: "stale overwrite", revision: beforeRename.classroom.revision },
      true,
      "PUT",
    )
  ).status === 409,
  "stale rename rejected",
);
check(
  (
    await request(
      "/api/classrooms/" + id,
      { revision: beforeRename.classroom.revision },
      true,
      "DELETE",
    )
  ).status === 409,
  "stale deletion rejected",
);
const renamed = (await request("/api/classrooms/" + id)).data;
check(
  (
    await request(
      "/api/classrooms/" + id,
      { revision: renamed.classroom.revision },
      true,
      "DELETE",
      { Origin: "https://evil.example" },
    )
  ).status === 403,
  "cross-origin deletion rejected",
);
check(
  (
    await request(
      "/api/classrooms/" + id,
      { revision: renamed.classroom.revision },
      false,
      "DELETE",
    )
  ).status === 401,
  "anonymous deletion rejected",
);
check(
  (
    await request(
      "/api/classrooms/" + crypto.randomUUID(),
      { revision: 0 },
      true,
      "DELETE",
    )
  ).status === 404,
  "unknown or unowned record deletion reveals no data",
);
check(
  (
    await request(
      "/api/classrooms/" + id,
      { revision: renamed.classroom.revision },
      true,
      "DELETE",
    )
  ).status === 200,
  "classroom moved into recoverable trash",
);
check(
  (await request("/api/classrooms/" + id)).status === 404,
  "trashed content cannot be read",
);
check(
  (await request("/api/classrooms/" + id + "?cursor=0&meta=0")).status === 404,
  "trashed content cannot be read with meta=0",
);
check(
  !(await request("/api/classrooms")).data.classrooms.some((c) => c.id === id),
  "trash hidden from classroom selector",
);
const deletedMcp = await rpc("tools/call", {
  name: "read_classroom",
  arguments: { classroom_id: id },
});
check(deletedMcp.data.result.isError, "MCP cannot read trashed classroom");
check(
  (
    await request("/api/classrooms/" + id + "/segments", {
      segments: [rows[0]],
    })
  ).status === 404,
  "deleted classroom rejects transcript writes",
);
const trash = await request(
  "/api/classrooms?manage=1&view=trash&q=Managed%20record",
);
check(
  trash.data.classrooms.some((c) => c.id === id && c.deleted_at),
  "trash exposes recovery metadata to owner",
);
check(
  (await request("/api/classrooms/" + id + "/restore", {}, false)).status ===
    401,
  "anonymous restore denied",
);
check(
  (
    await request("/api/classrooms/" + id + "/restore", {}, true, "POST", {
      Origin: "https://evil.example",
    })
  ).status === 403,
  "cross-origin restore denied",
);
check(
  (await request("/api/classrooms/" + id + "/restore", {})).status === 200,
  "classroom restored",
);
let testFailed = false;
try {
  const restored = (await request("/api/classrooms/" + id)).data;
  check(
    restored.classroom.title === "Managed record renamed" &&
      restored.segments.length === 102 &&
      restored.classroom.notes === renamed.classroom.notes &&
      restored.analyses.length === 1,
    "restoring retains original transcript notes analyses and title",
  );
  check(
    (
      await request(
        "/api/translate/models",
        { protocol: "deepseek", baseUrl: "https://api.deepseek.com" },
        false,
      )
    ).status === 401,
    "model discovery requires sign-in",
  );
  check(
    (
      await request("/api/translate/models", {
        protocol: "openai",
        baseUrl: "https://api.example.com/v1",
      })
    ).status === 400,
    "custom providers cannot borrow stored server key",
  );
  check(
    (
      await request("/api/translate/models", {
        protocol: "deepseek",
        baseUrl: "https://api.deepseek.com.evil.example",
      })
    ).status === 400,
    "lookalike provider cannot borrow stored server key",
  );
  check(
    (
      await request(
        "/api/translate/models",
        { protocol: "openai", baseUrl: "https://127.0.0.1/v1" },
        true,
        "POST",
        { "x-translation-key": "fake-test-key" },
      )
    ).status === 400,
    "private IP provider rejected before key transmission",
  );
  check(
    (
      await request(
        "/api/translate/models",
        { protocol: "openai", baseUrl: "http://api.example.com/v1" },
        true,
        "POST",
        { "x-translation-key": "fake-test-key" },
      )
    ).status === 400,
    "unencrypted provider rejected",
  );
  const ftsTranscript = await request(
    `/api/classrooms?manage=1&view=active&q=${encodeURIComponent("合并译文")}&scope=transcript`,
  );
  const ftsMatch = ftsTranscript.data?.classrooms?.find((c) => c.id === id);
  check(
    ftsTranscript.status === 200 &&
      Boolean(ftsMatch) &&
      ftsMatch.match_count >= 1 &&
      ftsMatch.matches?.some(
        (m) => m.source === "chinese" && typeof m.offset_ms === "number",
      ),
    "cross-class FTS5 search matches refined Chinese translation with offset_ms snippet",
  );
  const ftsNotes = await request(
    `/api/classrooms?manage=1&view=active&q=${encodeURIComponent("My own notes")}&scope=notes`,
  );
  check(
    ftsNotes.status === 200 &&
      ftsNotes.data?.classrooms?.some(
        (c) =>
          c.id === id && c.matches?.some((m) => m.source === "notes"),
      ),
    "cross-class FTS5 search filters by notes scope",
  );
  const ftsSummary = await request(
    `/api/classrooms?manage=1&view=active&q=${encodeURIComponent("grounded in")}&scope=summary`,
  );
  check(
    ftsSummary.status === 200 &&
      ftsSummary.data?.classrooms?.some(
        (c) =>
          c.id === id && c.matches?.some((m) => m.source === "summary"),
      ),
    "cross-class FTS5 search filters by summary scope",
  );
  const shortFallback = await request(
    `/api/classrooms?manage=1&view=active&q=${encodeURIComponent("合并")}&scope=transcript`,
  );
  check(
    shortFallback.status === 200 &&
      shortFallback.data?.classrooms?.some(
        (c) =>
          c.id === id &&
          c.matches?.some((m) => m.source === "chinese" && m.offset_ms === 0),
      ),
    "cross-class search falls back to LIKE for <3 char CJK queries",
  );
  check(
    (
      await request(
        `/api/classrooms?manage=1&view=active&q=test&scope=invalid`,
      )
    ).status === 400,
    "invalid search scope rejected with 400",
  );

  // Inline segment PATCH endpoint: auth, validation, grouped normalization, FTS5 sync, 409 conflict
  const beforePatch = await request(`/api/classrooms/${id}`);
  const patchTarget = beforePatch.data.segments[0];
  const patchRev = beforePatch.data.classroom.segments_revision ?? 0;
  check(
    (
      await request(
        `/api/classrooms/${id}/segments/${patchTarget.id}`,
        { english: "No auth", chinese: "无权限" },
        false,
        "PATCH",
      )
    ).status === 401,
    "PATCH segment denies anonymous requests",
  );
  check(
    (
      await request(
        `/api/classrooms/${id}/segments/${patchTarget.id}`,
        { english: "Cross origin", chinese: "跨站" },
        true,
        "PATCH",
        { Origin: "https://evil.example" },
      )
    ).status === 403,
    "PATCH segment denies cross-origin writes",
  );
  check(
    (
      await request(
        `/api/classrooms/${id}/segments/${patchTarget.id}`,
        { english: "   ", chinese: "空英文" },
        true,
        "PATCH",
      )
    ).status === 400,
    "PATCH segment rejects empty English text",
  );
  const patched = await request(
    `/api/classrooms/${id}/segments/${patchTarget.id}`,
    {
      english: "Corrected inline eigenvector formula.",
      chinese: "已修正的内联特征向量公式。",
      expected_segments_revision: patchRev,
    },
    true,
    "PATCH",
  );
  check(
    patched.status === 200 &&
      patched.data.segment.english === "Corrected inline eigenvector formula." &&
      patched.data.segment.chinese === "已修正的内联特征向量公式。" &&
      patched.data.segments_revision === patchRev + 1,
    "PATCH segment persists edited bilingual text and bumps segments_revision",
  );
  const stalePatch = await request(
    `/api/classrooms/${id}/segments/${patchTarget.id}`,
    {
      english: "Stale concurrent edit.",
      chinese: "过期并发编辑。",
      expected_segments_revision: patchRev,
    },
    true,
    "PATCH",
  );
  check(
    stalePatch.status === 409,
    "PATCH segment returns 409 on stale expected_segments_revision",
  );
  check(
    (
      await request(
        `/api/classrooms/${id}/segments/${patchTarget.id}`,
        null,
        false,
      )
    ).status === 401,
    "anonymous GET targeted segment group denied",
  );
  const expectedGroupLen = Math.max(
    1,
    Array.isArray(patchTarget.translation_group)
      ? patchTarget.translation_group.length
      : 0,
  );
  const targetedSeg = await request(
    `/api/classrooms/${id}/segments/${patchTarget.id}`,
  );
  check(
    targetedSeg.status === 200 &&
      targetedSeg.data?.classroom?.id === id &&
      typeof targetedSeg.data?.classroom?.title === "string" &&
      targetedSeg.data?.classroom?.segments_revision === patchRev + 1 &&
      Array.isArray(targetedSeg.data?.segments) &&
      targetedSeg.data.segments.length === expectedGroupLen &&
      targetedSeg.data.segments[0].id === patchTarget.id &&
      targetedSeg.data.segments[0].english ===
        "Corrected inline eigenvector formula.",
    `GET targeted segment group returns classroom metadata and conflicted segment (got status=${targetedSeg.status} len=${targetedSeg.data?.segments?.length})`,
  );
  check(
    (
      await request(
        `/api/classrooms/${id}/segments/${crypto.randomUUID()}`,
      )
    ).status === 404,
    "GET missing segment returns 404",
  );
  const ftsEdited = await request(
    `/api/classrooms?manage=1&view=active&q=${encodeURIComponent("eigenvector")}&scope=transcript`,
  );
  check(
    ftsEdited.status === 200 &&
      ftsEdited.data?.classrooms?.some((c) => c.id === id),
    "cross-class FTS5 search immediately reflects PATCH segment edit",
  );
  const beforeSpeakerTest = await request("/api/classrooms/" + id);
  const baseNotesRev = beforeSpeakerTest.data.classroom.revision;
  const baseSpeakerRev =
    beforeSpeakerTest.data.classroom.speaker_labels_revision ?? 0;
  const [concurrentNotesResp, concurrentSpeakersResp] = await Promise.all([
    request(
      "/api/classrooms/" + id,
      { notes: "Notes concurrent with speaker rename", revision: baseNotesRev },
      true,
      "PATCH",
    ),
    request(
      "/api/classrooms/" + id + "/speakers",
      {
        speaker_labels: { speaker_1: "Prof. Euler" },
        speaker_labels_revision: baseSpeakerRev,
      },
      true,
      "PATCH",
    ),
  ]);
  check(
    concurrentNotesResp.status === 200 &&
      concurrentNotesResp.data.revision === baseNotesRev + 1 &&
      concurrentSpeakersResp.status === 200 &&
      concurrentSpeakersResp.data.speaker_labels_revision ===
        baseSpeakerRev + 1 &&
      concurrentSpeakersResp.data.speaker_labels?.speaker_1 === "Prof. Euler",
    "concurrent notes PATCH and speaker_labels PATCH both succeed with HTTP 200",
  );
  const staleSpeakersResp = await request(
    "/api/classrooms/" + id + "/speakers",
    {
      speaker_labels: { speaker_1: "Stale Speaker" },
      speaker_labels_revision: baseSpeakerRev,
    },
    true,
    "PATCH",
  );
  check(
    staleSpeakersResp.status === 409,
    "stale speaker_labels_revision returns HTTP 409",
  );
  const latestAfterSpeaker = await request("/api/classrooms/" + id + "?segments=0");
  const latestClassroom = latestAfterSpeaker.data.classroom;
  const latestAnalyses = latestAfterSpeaker.data.analyses ?? [];
  const staleSpeakerPoll = await request(
    `/api/classrooms/${id}?segments=0&knownRevision=${latestClassroom.revision}&knownSegmentsRevision=${latestClassroom.segments_revision ?? 0}&knownSpeakerLabelsRevision=${baseSpeakerRev}&knownAnalysisCount=${latestAnalyses.length}&knownLatestAnalysisId=${encodeURIComponent(latestAnalyses[0]?.id ?? "")}`,
  );
  check(
    staleSpeakerPoll.status === 200 &&
      staleSpeakerPoll.data.unchanged !== true &&
      staleSpeakerPoll.data.classroom?.speaker_labels_revision ===
        baseSpeakerRev + 1 &&
      staleSpeakerPoll.data.classroom?.speaker_labels?.speaker_1 ===
        "Prof. Euler",
    "poll with stale knownSpeakerLabelsRevision returns updated classroom",
  );
  const freshSpeakerPoll = await request(
    `/api/classrooms/${id}?segments=0&knownRevision=${latestClassroom.revision}&knownSegmentsRevision=${latestClassroom.segments_revision ?? 0}&knownSpeakerLabelsRevision=${baseSpeakerRev + 1}&knownAnalysisCount=${latestAnalyses.length}&knownLatestAnalysisId=${encodeURIComponent(latestAnalyses[0]?.id ?? "")}`,
  );
  check(
    freshSpeakerPoll.status === 200 && freshSpeakerPoll.data.unchanged === true,
    "poll with current knownSpeakerLabelsRevision returns unchanged",
  );
  check(
    (
      await request(`/api/classrooms/${id}/summarize`, {
        templateId: "unknown-preset-id",
      })
    ).status === 400,
    "summarize rejects unknown templateId with 400",
  );
  check(
    (
      await request(`/api/classrooms/${id}/summarize`, {
        customTemplate: {
          name: "Oversized template",
          sections: Array.from({ length: 8 }, (_, idx) => ({
            title: `Section ${idx + 1}`,
            instruction: "x".repeat(300),
          })),
          guidance: "y".repeat(600),
        },
      })
    ).status === 400,
    "summarize rejects oversized customTemplate with 400",
  );
  check(
    (
      await request(`/api/classrooms/${id}/summarize`, {
        templateId: "stem-derivation",
        customTemplate: {
          name: "Conflict template",
          sections: [{ title: "Only one", instruction: "Conflict test" }],
        },
      })
    ).status === 400,
    "summarize rejects conflicting templateId and customTemplate with 400",
  );
  console.log(JSON.stringify({ checks, fixtureClassroom: id }));
} catch (error) {
  testFailed = true;
  throw error;
} finally {
  try {
    const current = await request("/api/classrooms/" + id);
    if (current.status === 200 && current.data?.classroom) {
      const deleted = await request(
        "/api/classrooms/" + id,
        { revision: current.data.classroom.revision },
        true,
        "DELETE",
      );
      if (!testFailed) {
        assert.equal(
          deleted.status,
          200,
          "cleanup soft-deleted integration fixture classroom",
        );
      }
    }
  } catch (cleanupError) {
    if (!testFailed) throw cleanupError;
  }
}
