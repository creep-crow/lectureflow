import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { renderToStaticMarkup } from "react-dom/server";
import React from "react";
import ts from "typescript";

const reactUrl = import.meta.resolve("react");
const lucideUrl = import.meta.resolve("lucide-react");

const asModule = (code) =>
  "data:text/javascript;base64," + Buffer.from(code).toString("base64");

async function compileTs(relativePath, replacements = [], isTsx = false) {
  let source = await readFile(new URL(relativePath, import.meta.url), "utf8");
  if (isTsx) {
    source = source.replace(/^"use client";\s*/m, "");
    source = source.replaceAll('"react"', JSON.stringify(reactUrl));
    source = source.replaceAll('"lucide-react"', JSON.stringify(lucideUrl));
  }
  for (const [pattern, replacement] of replacements) {
    source = source.replaceAll(pattern, replacement);
  }
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
      ...(isTsx ? { jsx: ts.JsxEmit.React } : {}),
    },
  }).outputText;
  return isTsx
    ? `import React from ${JSON.stringify(reactUrl)};\n${compiled}`
    : compiled;
}

const abortableSleepUrl = asModule(
  await compileTs("../lib/abortable-sleep.ts"),
);
const typesUrl = asModule(await compileTs("../lib/classroom-types.ts"));
const pollingUrl = asModule(
  await compileTs("../lib/classroom-polling.ts", [
    ['from "./classroom-types"', `from ${JSON.stringify(typesUrl)}`],
  ]),
);
const semanticUrl = asModule(
  await compileTs("../lib/semantic-translation.ts", [
    ['from "./classroom-types"', `from ${JSON.stringify(typesUrl)}`],
  ]),
);
const clientUrl = asModule(
  await compileTs("../lib/classroom-client.ts", [
    ['from "./abortable-sleep"', `from ${JSON.stringify(abortableSleepUrl)}`],
    ['from "./classroom-types"', `from ${JSON.stringify(typesUrl)}`],
    ['from "./classroom-polling"', `from ${JSON.stringify(pollingUrl)}`],
    ['from "./semantic-translation"', `from ${JSON.stringify(semanticUrl)}`],
  ]),
);
const idbHelpersUrl = asModule(await compileTs("../lib/idb-helpers.ts"));
const journalUrl = asModule(
  await compileTs("../lib/segment-journal.ts", [
    ['from "./idb-helpers"', `from ${JSON.stringify(idbHelpersUrl)}`],
    ['from "./semantic-translation"', `from ${JSON.stringify(semanticUrl)}`],
  ]),
);
const saveQueueUrl = asModule(await compileTs("../lib/save-queue.ts"));
const archiveJournalUrl = asModule(
  await compileTs("../lib/archive-journal.ts", [
    ['from "./classroom-client"', `from ${JSON.stringify(clientUrl)}`],
    ['from "./save-queue"', `from ${JSON.stringify(saveQueueUrl)}`],
    ['from "./segment-journal"', `from ${JSON.stringify(journalUrl)}`],
  ]),
);
const navGuardUrl = asModule(await compileTs("../lib/navigation-guard.ts"));
const recoveryBannerUrl = asModule(
  await compileTs(
    "../components/recovery-banner.tsx",
    [
      ['"@/lib/classroom-client"', JSON.stringify(clientUrl)],
      ['"@/lib/navigation-guard"', JSON.stringify(navGuardUrl)],
    ],
    true,
  ),
);
const classroomLinkUrl = asModule(
  await compileTs(
    "../components/classroom-link.tsx",
    [['"@/lib/navigation-guard"', JSON.stringify(navGuardUrl)]],
    true,
  ),
);
const quarantineDrawerUrl = asModule(
  await compileTs(
    "../components/quarantine-recovery-drawer.tsx",
    [
      ['"@/components/classroom-link"', JSON.stringify(classroomLinkUrl)],
      ['"@/lib/classroom-types"', JSON.stringify(typesUrl)],
    ],
    true,
  ),
);

const { createSegmentJournal, journalKey } = await import(journalUrl);
const {
  createArchiveJournalController,
  hydrateClassroomJournalForExport,
  mergeArchiveSegments,
  mergeSyncedSegmentsIntoServer,
  summarizeArchiveJournalCounts,
} = await import(archiveJournalUrl);
const { RecoveryBanner } = await import(recoveryBannerUrl);
const { QuarantineRecoveryDrawer } = await import(quarantineDrawerUrl);

function makeSeg(id, offsetMs, overrides = {}) {
  return {
    id,
    english: `English ${id}`,
    chinese: `中文 ${id}`,
    offset_ms: offsetMs,
    ...overrides,
  };
}

function makePending(classroomId, seg, version = 1, seq = 1) {
  return {
    key: journalKey(classroomId, seg.id),
    classroomId,
    segment: seg,
    version,
    seq,
    updatedAt: 1000 + seq,
  };
}

function makeQuarantined(classroomId, seg, status = 422, reason = "格式无效") {
  return {
    key: journalKey(classroomId, seg.id),
    classroomId,
    segment: seg,
    status,
    reason,
    quarantinedAt: 2000,
    sourceVersion: 1,
  };
}

test("mergeArchiveSegments merges server, pending, quarantined, and pending speaker edits in chronological order", () => {
  const server = [makeSeg("s1", 1000), makeSeg("s3", 3000)];
  const pending = [
    makePending("c1", makeSeg("s2", 2000, { chinese: "待同步译文" }), 1, 1),
  ];
  const quarantined = [
    makeQuarantined("c1", makeSeg("s4", 4000, { chinese: "隔离译文" }), 422),
    // Duplicate ID with pending should defer to pending
    makeQuarantined("c1", makeSeg("s2", 2000, { chinese: "旧隔离译文" }), 422),
  ];
  const pendingSpeakers = [
    {
      key: "c1:s2",
      classroomId: "c1",
      anchorId: "s2",
      targetIds: ["s2", "s3"],
      speaker: "S1",
      token: 1,
      updatedAt: 3000,
    },
  ];

  const merged = mergeArchiveSegments(
    server,
    pending,
    quarantined,
    pendingSpeakers,
  );
  assert.deepEqual(
    merged.map((s) => s.id),
    ["s1", "s2", "s3", "s4"],
  );
  assert.equal(merged[1].chinese, "待同步译文");
  assert.equal(merged[1].speaker, "S1");
  assert.equal(merged[2].speaker, "S1");
  assert.equal(merged[3].chinese, "隔离译文");
});

test("summarizeArchiveJournalCounts aggregates pending and quarantined counts per classroom", () => {
  const counts = summarizeArchiveJournalCounts(
    [
      makePending("c1", makeSeg("s1", 1000), 1, 1),
      makePending("c1", makeSeg("s2", 2000), 2, 2),
      makePending("c2", makeSeg("s3", 3000), 3, 3),
    ],
    [
      makeQuarantined("c1", makeSeg("q1", 4000)),
      makeQuarantined("c3", makeSeg("q2", 5000)),
    ],
  );
  assert.deepEqual(counts, {
    c1: { pending: 2, quarantined: 1 },
    c2: { pending: 1, quarantined: 0 },
    c3: { pending: 0, quarantined: 1 },
  });
});

test("hydrateClassroomJournalForExport merges classroom journal entries and degrades cleanly when IDB fails", async () => {
  const journal = createSegmentJournal(null);
  await journal.putPending(makePending("c1", makeSeg("p1", 1500), 1, 1));
  await journal.putQuarantined(makeQuarantined("c1", makeSeg("q1", 2500)));
  await journal.putPendingSpeaker({
    key: "c1:s1",
    classroomId: "c1",
    anchorId: "s1",
    targetIds: ["s1"],
    speaker: "S2",
    token: 1,
    updatedAt: 500,
  });
  // Unrelated classroom should not leak into c1 export
  await journal.putPending(makePending("c2", makeSeg("other", 500), 1, 1));

  const server = [makeSeg("s1", 1000), makeSeg("s2", 2000)];
  const exported = await hydrateClassroomJournalForExport(
    journal,
    "c1",
    server,
  );
  assert.deepEqual(
    exported.map((s) => s.id),
    ["s1", "p1", "s2", "q1"],
  );
  assert.equal(exported[0].speaker, "S2");
  journal.close();

  // Degraded journal throws -> falls back cleanly to server segments
  const brokenJournal = {
    listPendingForClassroom: async () => {
      throw new Error("IDB unavailable");
    },
    listQuarantinedForClassroom: async () => [],
    listPendingSpeakersForClassroom: async () => [],
  };
  const fallback = await hydrateClassroomJournalForExport(
    brokenJournal,
    "c1",
    server,
  );
  assert.deepEqual(fallback, server);
});

test("archive journal controller hydrates, replays via flushSegmentBatch, acks saved rows, and closes cleanly", async () => {
  const journal = createSegmentJournal(null);
  let closeCalled = 0;
  const wrappedJournal = {
    ...journal,
    close() {
      closeCalled += 1;
      journal.close();
    },
  };

  await wrappedJournal.putPending(makePending("c1", makeSeg("p1", 1000), 1, 1));
  await wrappedJournal.putPending(makePending("c1", makeSeg("p2", 2000), 2, 2));
  await wrappedJournal.putPending(makePending("c2", makeSeg("other", 500), 1, 1));

  const posted = [];
  const syncedBatches = [];
  const controller = createArchiveJournalController({
    classroomId: "c1",
    journal: wrappedJournal,
    postBatch: async (cid, segs) => {
      posted.push({ cid, ids: segs.map((s) => s.id) });
      return { saved: segs.length, segments_revision: 5 };
    },
    onSegmentsSynced: (segs, rev) => {
      syncedBatches.push({ ids: segs.map((s) => s.id), rev });
    },
  });

  const hydrated = await controller.hydrate();
  assert.equal(hydrated.pendingEntries.length, 2);

  const ok = await controller.replayPending();
  assert.equal(ok, true);
  assert.deepEqual(posted, [{ cid: "c1", ids: ["p1", "p2"] }]);
  assert.deepEqual(syncedBatches, [{ ids: ["p1", "p2"], rev: 5 }]);
  assert.equal(controller.getSnapshot().pendingEntries.length, 0);
  assert.equal((await journal.listPendingForClassroom("c1")).length, 0);
  // Other classroom's pending entries remain untouched
  assert.equal((await journal.listPendingForClassroom("c2")).length, 1);

  controller.close();
  assert.equal(closeCalled, 1);
});

test("archive journal controller guards replay against active inline edits and preserves manual edits", async () => {
  const journal = createSegmentJournal(null);
  await journal.putPending(makePending("c1", makeSeg("p1", 1000), 1, 1));

  let editing = true;
  let postCount = 0;
  const controller = createArchiveJournalController({
    classroomId: "c1",
    journal,
    hasActiveEdit: () => editing,
    postBatch: async () => {
      postCount += 1;
      return { saved: 1, segments_revision: 2 };
    },
  });

  await controller.hydrate();
  const deferred = await controller.replayPending();
  assert.equal(deferred, false);
  assert.equal(postCount, 0);
  assert.equal(controller.getSnapshot().pendingEntries.length, 1);

  // Once inline edit ends, replay proceeds
  editing = false;
  const replayed = await controller.replayPending();
  assert.equal(replayed, true);
  assert.equal(postCount, 1);
  assert.equal(controller.getSnapshot().pendingEntries.length, 0);
  controller.close();

  // mergeSyncedSegmentsIntoServer preserves manually_edited server rows
  const server = [
    makeSeg("s1", 1000, {
      english: "Manual English",
      chinese: "手动译文",
      manually_edited: true,
    }),
  ];
  const merged = mergeSyncedSegmentsIntoServer(server, [
    makeSeg("s1", 1000, { english: "Stale English", chinese: "旧译文" }),
    makeSeg("s2", 2000),
  ]);
  assert.equal(merged[0].english, "Manual English");
  assert.equal(merged[0].chinese, "手动译文");
  assert.equal(merged[1].id, "s2");
});

test("archive journal controller prunes superseded pending entries on server reload", async () => {
  const journal = createSegmentJournal(null);
  await journal.putPending(
    makePending("c1", makeSeg("s1", 1000, { english: "Old text" }), 1, 1),
  );
  await journal.putPending(
    makePending("c1", makeSeg("s2", 2000, { english: "New unsaved" }), 2, 2),
  );

  const controller = createArchiveJournalController({
    classroomId: "c1",
    journal,
  });
  await controller.hydrate();
  assert.equal(controller.getSnapshot().pendingEntries.length, 2);

  const pruned = await controller.pruneSuperseded([
    makeSeg("s1", 1000, {
      english: "Edited on server",
      manually_edited: true,
    }),
  ]);
  assert.equal(pruned, 1);
  assert.deepEqual(
    controller.getSnapshot().pendingEntries.map((e) => e.segment.id),
    ["s2"],
  );
  assert.deepEqual(
    (await journal.listPendingForClassroom("c1")).map((e) => e.segment.id),
    ["s2"],
  );
  controller.close();
});

test("archive journal controller quarantines rejected segments and supports retry and permanent dismiss", async () => {
  const journal = createSegmentJournal(null);
  await journal.putPending(makePending("c1", makeSeg("q1", 1000), 1, 1));
  await journal.putQuarantined(
    makeQuarantined("c1", makeSeg("q2", 2000), 404, "课堂已移入回收站。"),
  );

  let shouldFail = true;
  const controller = createArchiveJournalController({
    classroomId: "c1",
    journal,
    postBatch: async () => {
      if (shouldFail) {
        const err = new Error("Payload invalid");
        err.status = 422;
        throw err;
      }
      return { saved: 1, segments_revision: 3 };
    },
  });

  await controller.hydrate();
  // First replay hits 422 -> moves q1 to quarantine instead of discarding
  await controller.replayPending();
  assert.equal(controller.getSnapshot().pendingEntries.length, 0);
  assert.deepEqual(
    controller.getSnapshot().quarantinedEntries.map((q) => q.segment.id),
    ["q1", "q2"],
  );
  assert.equal((await journal.listQuarantinedForClassroom("c1")).length, 2);

  // Retry q1 once server accepts it -> restored, saved, and removed from quarantine
  shouldFail = false;
  const retried = await controller.retryQuarantinedItem("q1");
  assert.equal(retried, true);
  assert.deepEqual(
    controller.getSnapshot().quarantinedEntries.map((q) => q.segment.id),
    ["q2"],
  );

  // Explicit dismiss removes q2 permanently from IndexedDB
  await controller.dismissQuarantinedItem("q2");
  assert.equal(controller.getSnapshot().quarantinedEntries.length, 0);
  assert.equal((await journal.listQuarantinedForClassroom("c1")).length, 0);
  controller.close();
});

test("RecoveryBanner renders retry, secondary, and tertiary recovery actions", () => {
  const html = renderToStaticMarkup(
    React.createElement(RecoveryBanner, {
      error: {
        message:
          "当前课堂有 2 段待同步转写、1 段异常隔离分段保存在本地，尚未完成服务器同步。",
      },
      retryLabel: "重试同步",
      onRetry: () => {},
      secondaryLabel: "管理异常分段 (1)",
      onSecondaryAction: () => {},
      tertiaryLabel: "导出本地备份",
      onTertiaryAction: () => {},
    }),
  );
  assert.match(html, /重试同步/);
  assert.match(html, /管理异常分段 \(1\)/);
  assert.match(html, /导出本地备份/);
});

test("QuarantineRecoveryDrawer renders archive classroom quarantined segments with retry and dismiss actions", () => {
  const html = renderToStaticMarkup(
    React.createElement(QuarantineRecoveryDrawer, {
      open: true,
      onClose: () => {},
      activeRetryableItems: [
        makeQuarantined("c1", makeSeg("q1", 12_000), 422, "字段超长"),
      ],
      backgroundRetryableItems: [],
      orphaned404Items: [],
      classroomTitles: { c1: "Algorithms 101" },
      onExportActiveClassroom: () => {},
      onRetryActiveGroup: () => {},
      onExportBackgroundRetryable: () => {},
      onRetryBackgroundGroup: () => {},
      onExportOrphaned404: () => {},
      onDismissOrphaned404: () => {},
      onRetryItem: () => {},
      onDismissItem: () => {},
    }),
  );
  assert.match(html, /当前课堂 · 1 段可重试/);
  assert.match(html, /English q1/);
  assert.match(html, /重试同步/);
  assert.match(html, /移除/);
});
