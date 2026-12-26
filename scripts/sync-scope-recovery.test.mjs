import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { renderToStaticMarkup } from "react-dom/server";
import React, { act } from "react";
import ts from "typescript";

const reactUrl = import.meta.resolve("react");
const lucideUrl = import.meta.resolve("lucide-react");

const asModule = (code) =>
  "data:text/javascript;base64," + Buffer.from(code).toString("base64");

async function compileTs(relativePath, replacements = [], isTsx = false) {
  let source = await readFile(new URL(relativePath, import.meta.url), "utf8");
  source = source.replace(/^"use client";\s*/m, "");
  if (isTsx) {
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

const typesUrl = asModule(await compileTs("../lib/classroom-types.ts"));
const semanticUrl = asModule(
  await compileTs("../lib/semantic-translation.ts", [
    ['"./classroom-types"', JSON.stringify(typesUrl)],
  ]),
);
const pollingUrl = asModule(
  await compileTs("../lib/classroom-polling.ts", [
    ['"./classroom-types"', JSON.stringify(typesUrl)],
  ]),
);
const abortableSleepUrl = asModule(await compileTs("../lib/abortable-sleep.ts"));
const clientUrl = asModule(
  await compileTs("../lib/classroom-client.ts", [
    ['"./abortable-sleep"', JSON.stringify(abortableSleepUrl)],
    ['"./classroom-types"', JSON.stringify(typesUrl)],
    ['"./classroom-polling"', JSON.stringify(pollingUrl)],
    ['"./semantic-translation"', JSON.stringify(semanticUrl)],
  ]),
);
const idbHelpersUrl = asModule(await compileTs("../lib/idb-helpers.ts"));
const journalUrl = asModule(
  await compileTs("../lib/segment-journal.ts", [
    ['"./idb-helpers"', JSON.stringify(idbHelpersUrl)],
    ['"./semantic-translation"', JSON.stringify(semanticUrl)],
  ]),
);
const saveQueueUrl = asModule(await compileTs("../lib/save-queue.ts"));
const navGuardUrl = asModule(await compileTs("../lib/navigation-guard.ts"));
const classroomLinkUrl = asModule(
  await compileTs(
    "../components/classroom-link.tsx",
    [['"@/lib/navigation-guard"', JSON.stringify(navGuardUrl)]],
    true,
  ),
);
const syncScopeUrl = asModule(await compileTs("../lib/sync-scope.ts"));
const drawerUrl = asModule(
  await compileTs(
    "../components/quarantine-recovery-drawer.tsx",
    [
      ['"@/lib/classroom-types"', JSON.stringify(typesUrl)],
      ['"@/components/classroom-link"', JSON.stringify(classroomLinkUrl)],
    ],
    true,
  ),
);

const { summarizeWorkspaceSyncScope } = await import(syncScopeUrl);
const { guardClassroomLeave } = await import(navGuardUrl);
const { QuarantineRecoveryDrawer } = await import(drawerUrl);
const { createSegmentJournal, journalKey } = await import(journalUrl);
const { flushSegmentBatch } = await import(saveQueueUrl);
const { buildGroupedClassroomExport } = await import(clientUrl);

function makeQuarantined(overrides) {
  return {
    key: `${overrides.classroomId}:${overrides.id}`,
    classroomId: overrides.classroomId,
    segment: {
      id: overrides.id,
      offset_ms: overrides.offset_ms ?? 14000,
      english: overrides.english ?? "Gradient descent iteratively adjusts parameters.",
      chinese: overrides.chinese ?? "",
    },
    status: overrides.status ?? 422,
    reason: overrides.reason ?? "网络超时，等待重试",
    quarantinedAt: overrides.quarantinedAt ?? 1000,
  };
}

test("summarizeWorkspaceSyncScope reports background pause status without blocking active navigation", () => {
  const scope = summarizeWorkspaceSyncScope({
    activeClassroomId: "cls-active",
    unsavedByClassroom: { "cls-bg": 3 },
    pausedClassrooms: ["cls-bg"],
    quarantined: [
      makeQuarantined({
        classroomId: "cls-active",
        id: "seg-1",
        status: 422,
        offset_ms: 46000,
      }),
      makeQuarantined({
        classroomId: "cls-deleted",
        id: "seg-2",
        status: 404,
        offset_ms: 14000,
        reason: "Classroom not found",
      }),
      makeQuarantined({
        classroomId: "cls-deleted",
        id: "seg-3",
        status: 404,
        offset_ms: 31000,
        reason: "Classroom not found",
      }),
    ],
  });

  assert.equal(scope.unsaved, 3);
  assert.equal(scope.activeUnsaved, 0);
  assert.equal(scope.backgroundUnsaved, 3);
  assert.equal(scope.blockingUnsaved, 0);
  assert.equal(scope.syncPaused, true);
  assert.equal(scope.activeSyncPaused, false);
  assert.equal(scope.pausedClassroomCount, 1);
  assert.equal(scope.backgroundPausedCount, 1);
  assert.equal(scope.retryableQuarantinedCount, 1);
  assert.equal(scope.orphaned404Count, 2);
  assert.equal(scope.totalQuarantinedCount, 3);
  assert.equal(scope.hasRetryableWork, true);
  assert.equal(scope.isOrphaned404Only, false);
  assert.equal(scope.pendingSyncLabel, "3 段待保存（含 1 个后台课堂已暂停）");
  assert.equal(scope.primaryRetryLabel, "恢复全部同步");

  // Navigation guard must allow leaving to /records when only background queue is paused
  const allowed = guardClassroomLeave({
    recording: false,
    busy: false,
    summaryGenerating: false,
    unsaved: scope.blockingUnsaved,
    translationPending: 0,
    hasPendingNotes: () => false,
    flushSaves: async () => false,
    flushNotes: async () => true,
  });
  assert.equal(allowed, true);
});

test("summarizeWorkspaceSyncScope excludes orphaned 404-only items from retry button", () => {
  const scope = summarizeWorkspaceSyncScope({
    activeClassroomId: "cls-active",
    unsavedByClassroom: {},
    pausedClassrooms: [],
    quarantined: [
      makeQuarantined({
        classroomId: "cls-deleted",
        id: "seg-404-1",
        status: 404,
        reason: "Classroom not found",
      }),
      makeQuarantined({
        classroomId: "cls-deleted",
        id: "seg-404-2",
        status: 404,
        reason: "Classroom not found",
      }),
    ],
  });

  assert.equal(scope.showSyncBar, true);
  assert.equal(scope.hasRetryableWork, false);
  assert.equal(scope.isOrphaned404Only, true);
  assert.equal(scope.retryableQuarantinedCount, 0);
  assert.equal(scope.orphaned404Count, 2);
  assert.equal(scope.blockingUnsaved, 0);
});

test("summarizeWorkspaceSyncScope keeps leave guard for unexported paused active classroom and releases after explicit export", () => {
  const activeFlushing = summarizeWorkspaceSyncScope({
    activeClassroomId: "cls-active",
    unsavedByClassroom: { "cls-active": 2 },
    pausedClassrooms: [],
    quarantined: [],
  });
  assert.equal(activeFlushing.blockingUnsaved, 2);
  assert.equal(activeFlushing.syncPaused, false);
  assert.equal(activeFlushing.pendingSyncLabel, "2 段待保存");
  assert.equal(activeFlushing.primaryRetryLabel, "重试同步");

  const activePausedUnexported = summarizeWorkspaceSyncScope({
    activeClassroomId: "cls-active",
    unsavedByClassroom: { "cls-active": 2, "cls-bg": 1 },
    pausedClassrooms: ["cls-active", "cls-bg"],
    quarantined: [],
  });
  assert.equal(activePausedUnexported.blockingUnsaved, 2);
  assert.equal(activePausedUnexported.syncPaused, true);
  assert.equal(activePausedUnexported.activeSyncPaused, true);
  assert.equal(activePausedUnexported.pausedClassroomCount, 2);
  assert.equal(activePausedUnexported.backgroundPausedCount, 1);
  assert.equal(
    activePausedUnexported.pendingSyncLabel,
    "3 段待保存（当前及 1 个后台课堂已暂停）",
  );
  assert.equal(activePausedUnexported.primaryRetryLabel, "恢复全部同步");

  const activePausedExported = summarizeWorkspaceSyncScope({
    activeClassroomId: "cls-active",
    unsavedByClassroom: { "cls-active": 2, "cls-bg": 1 },
    pausedClassrooms: ["cls-active", "cls-bg"],
    quarantined: [],
    activeClassroomExported: true,
  });
  assert.equal(activePausedExported.blockingUnsaved, 0);
  assert.equal(activePausedExported.activeSyncPaused, true);
});

test("in-memory journal paused on 404 stale revision keeps leave guard until explicit export while unrelated saved classroom proceeds", async () => {
  const journal = createSegmentJournal(null);
  const classroomId = "cls-active";
  const segmentId = "seg-1";
  const key = journalKey(classroomId, segmentId);

  // Hold newer revision v2 in the in-memory journal
  await journal.putPending({
    key,
    classroomId,
    segment: {
      id: segmentId,
      offset_ms: 0,
      english: "Newer unpersisted revision",
      chinese: "较新的未保存译文",
    },
    version: 2,
    seq: 1,
    updatedAt: 2000,
  });

  // Flush an older revision v1 that returns 404; quarantine refuses v1 because v2 is held
  const staleQueue = new Map([
    [
      segmentId,
      {
        classroomId,
        segment: {
          id: segmentId,
          offset_ms: 0,
          english: "Older revision",
          chinese: "",
        },
        version: 1,
        seq: 1,
      },
    ],
  ]);

  const paused = new Set();
  const result = await flushSegmentBatch({
    queue: staleQueue,
    pausedClassrooms: paused,
    postBatch: async () => {
      const err = new Error("Classroom not found");
      err.status = 404;
      throw err;
    },
    onAck: async () => {},
    onQuarantine: async (item, status, reason) =>
      journal.quarantinePending(
        {
          key: journalKey(item.classroomId, item.segment.id),
          classroomId: item.classroomId,
          segment: item.segment,
          status,
          reason,
          quarantinedAt: 3000,
        },
        item.version,
      ),
  });

  assert.equal(result.quarantinedCount, 0);
  assert.deepEqual(result.deferredClassrooms, [classroomId]);
  for (const id of result.deferredClassrooms ?? []) {
    paused.add(id);
  }

  const remainingPending = await journal.listAllPending();
  assert.equal(remainingPending.length, 1);
  assert.equal(remainingPending[0].version, 2);

  const scope = summarizeWorkspaceSyncScope({
    activeClassroomId: classroomId,
    unsavedByClassroom: { [classroomId]: remainingPending.length },
    pausedClassrooms: [...paused],
    quarantined: await journal.listAllQuarantined(),
  });
  assert.equal(scope.unsaved, 1);
  assert.equal(scope.activeSyncPaused, true);
  assert.equal(scope.blockingUnsaved, 1);

  let blockedMessage = "";
  const allowedBeforeExport = await guardClassroomLeave({
    recording: false,
    busy: false,
    summaryGenerating: false,
    unsaved: scope.blockingUnsaved,
    translationPending: 0,
    hasPendingNotes: () => false,
    flushSaves: async () => false,
    flushNotes: async () => true,
    onBlocked: (msg) => {
      blockedMessage = msg;
    },
  });
  assert.equal(allowedBeforeExport, false);
  assert.match(blockedMessage, /导出备份/);

  // Explicit backup export releases the paused leave guard for that revision
  const scopeAfterExport = summarizeWorkspaceSyncScope({
    activeClassroomId: classroomId,
    unsavedByClassroom: { [classroomId]: remainingPending.length },
    pausedClassrooms: [...paused],
    quarantined: await journal.listAllQuarantined(),
    activeClassroomExported: true,
  });
  assert.equal(scopeAfterExport.blockingUnsaved, 0);
  const allowedAfterExport = guardClassroomLeave({
    recording: false,
    busy: false,
    summaryGenerating: false,
    unsaved: scopeAfterExport.blockingUnsaved,
    translationPending: 0,
    hasPendingNotes: () => false,
    flushSaves: async () => false,
    flushNotes: async () => true,
  });
  assert.equal(allowedAfterExport, true);

  // Unrelated saved classroom is still permitted to navigate freely
  const unrelatedScope = summarizeWorkspaceSyncScope({
    activeClassroomId: "cls-saved",
    unsavedByClassroom: { [classroomId]: remainingPending.length },
    pausedClassrooms: [...paused],
    quarantined: [],
  });
  assert.equal(unrelatedScope.unsaved, 1);
  assert.equal(unrelatedScope.activeUnsaved, 0);
  assert.equal(unrelatedScope.blockingUnsaved, 0);
  const unrelatedAllowed = guardClassroomLeave({
    recording: false,
    busy: false,
    summaryGenerating: false,
    unsaved: unrelatedScope.blockingUnsaved,
    translationPending: 0,
    hasPendingNotes: () => false,
    flushSaves: async () => false,
    flushNotes: async () => true,
  });
  assert.equal(unrelatedAllowed, true);
});

test("buildGroupedClassroomExport separates deleted classrooms at 00:00 with source classroom IDs", () => {
  const { filename, content } = buildGroupedClassroomExport({
    title: "已删除课堂备份 (2 个课堂)",
    groups: [
      {
        classroomId: "cls-deleted-alpha",
        segments: [
          {
            id: "seg-a1",
            offset_ms: 0,
            english: "Alpha opening remark.",
            chinese: "阿尔法开场白。",
          },
        ],
      },
      {
        classroomId: "cls-deleted-beta",
        title: "Linear Algebra",
        segments: [
          {
            id: "seg-b1",
            offset_ms: 0,
            english: "Beta opening remark.",
            chinese: "贝塔开场白。",
          },
        ],
      },
    ],
  });

  assert.equal(filename, "已删除课堂备份 (2 个课堂).md");
  const alphaHeadingIdx = content.indexOf("## 课堂 (cls-deleted-alpha)");
  const alphaTextIdx = content.indexOf("[00:00] Alpha opening remark.");
  const betaHeadingIdx = content.indexOf("## Linear Algebra (cls-deleted-beta)");
  const betaTextIdx = content.indexOf("[00:00] Beta opening remark.");

  assert.ok(alphaHeadingIdx >= 0, "expected section heading for cls-deleted-alpha");
  assert.ok(betaHeadingIdx >= 0, "expected section heading for cls-deleted-beta");
  assert.ok(alphaHeadingIdx < alphaTextIdx && alphaTextIdx < betaHeadingIdx);
  assert.ok(betaHeadingIdx < betaTextIdx);
});

test("QuarantineRecoveryDrawer renders classroom subgroup headers, plain-language orphaned heading, and Trash link", () => {
  const html = renderToStaticMarkup(
    React.createElement(QuarantineRecoveryDrawer, {
      open: true,
      onClose: () => {},
      classroomTitles: {
        "cls-bg-named": "Linear Algebra Week 4",
        "cls-deleted-named": "Distributed Systems Lab",
      },
      activeRetryableItems: [
        makeQuarantined({
          classroomId: "cls-active",
          id: "seg-1",
          offset_ms: 46000,
          status: 422,
          reason: "网络超时，等待重试",
          english: "The goal is not to memorize the training data, but to generalize.",
        }),
      ],
      backgroundRetryableItems: [
        makeQuarantined({
          classroomId: "cls-bg-named",
          id: "seg-bg-1",
          offset_ms: 12000,
          status: 500,
          reason: "同步服务繁忙",
          english: "Eigenvalues of a symmetric matrix are always real.",
        }),
        makeQuarantined({
          classroomId: "cls-bg-unnamed-1234",
          id: "seg-bg-2",
          offset_ms: 25000,
          status: 500,
          reason: "网络连接超时",
          english: "Orthogonal projections minimize Euclidean distance.",
        }),
      ],
      orphaned404Items: [
        makeQuarantined({
          classroomId: "cls-deleted-named",
          id: "seg-2",
          offset_ms: 14000,
          status: 404,
          reason: "Classroom deleted",
          english: "Gradient descent iteratively adjusts parameters.",
        }),
        makeQuarantined({
          classroomId: "cls-deleted-anon-99",
          id: "seg-3",
          offset_ms: 31000,
          status: 404,
          reason: "Classroom deleted",
          english: "Overfitting occurs when a model captures noise.",
        }),
      ],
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

  assert.match(html, /异常分段管理/);
  assert.match(html, /当前课堂 · 1 段可重试/);
  assert.match(html, /其他课堂 · 2 段可重试/);
  assert.match(html, /Linear Algebra Week 4/);
  assert.match(html, /未命名课堂 \(cls-bg-u\)/);
  assert.match(html, /导出备份/);
  assert.match(html, /全部重试/);
  assert.match(html, /00:46/);
  assert.match(html, /网络超时，等待重试/);
  assert.match(html, /The goal is not to memorize the training data/);

  assert.match(html, /已移入回收站或删除的课堂 · 2 段/);
  assert.doesNotMatch(html, /404/);
  assert.match(html, /href="\/records\?view=trash"/);
  assert.match(html, /前往回收站恢复/);
  assert.match(html, /Distributed Systems Lab/);
  assert.match(html, /未命名课堂 \(cls-dele\)/);
  assert.match(html, /导出全部备份/);
  assert.match(html, /全部移除/);
  assert.match(html, /00:14/);
  assert.match(html, /00:31/);
  assert.match(html, /对应课堂已移入回收站，可在回收站恢复后重试/);
  assert.match(html, /重试同步/);
  assert.match(html, /移除/);
  // Confirmation bars are NOT visible before clicking 移除 or 全部移除
  assert.doesNotMatch(html, /确认全部移除/);
  assert.doesNotMatch(html, /确认移除/);
});

function createMinimalDom() {
  class FakeNode {
    constructor(nodeType, nodeName) {
      this.nodeType = nodeType;
      this.nodeName = nodeName;
      this.parentNode = null;
      this.childNodes = [];
      this.ownerDocument = null;
      this._listeners = new Map();
    }
    get firstChild() {
      return this.childNodes[0] || null;
    }
    get lastChild() {
      return this.childNodes[this.childNodes.length - 1] || null;
    }
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? this.parentNode.childNodes[idx + 1] || null : null;
    }
    get previousSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx > 0 ? this.parentNode.childNodes[idx - 1] || null : null;
    }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (!ref) return this.appendChild(child);
      if (child.parentNode) child.parentNode.removeChild(child);
      const idx = this.childNodes.indexOf(ref);
      child.parentNode = this;
      if (idx === -1) this.childNodes.push(child);
      else this.childNodes.splice(idx, 0, child);
      return child;
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx !== -1) {
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this._listeners.get(type)?.delete(fn);
    }
    dispatchEvent(event) {
      const ownListeners = this._listeners.get(event.type);
      if (ownListeners) {
        for (const fn of ownListeners) fn(event);
      }
      let node = this.parentNode;
      while (node) {
        const listeners = node._listeners.get(event.type);
        if (listeners) {
          for (const fn of listeners) fn(event);
        }
        node = node.parentNode;
      }
      return true;
    }
    get textContent() {
      return this.childNodes.map((c) => c.textContent).join("");
    }
    set textContent(v) {
      this.childNodes = [];
      if (v !== "") {
        this.appendChild(this.ownerDocument.createTextNode(String(v)));
      }
    }
  }

  class FakeText extends FakeNode {
    constructor(v) {
      super(3, "#text");
      this._v = String(v);
    }
    get nodeValue() {
      return this._v;
    }
    set nodeValue(v) {
      this._v = String(v);
    }
    get textContent() {
      return this._v;
    }
  }

  class FakeElement extends FakeNode {
    constructor(tagName) {
      super(1, tagName.toUpperCase());
      this.tagName = this.nodeName;
      this.attributes = new Map();
      this.style = {};
      this.disabled = false;
      this.className = "";
    }
    setAttribute(k, v) {
      const val = String(v);
      this.attributes.set(k, val);
      if (k === "class") this.className = val;
      if (k === "disabled") this.disabled = true;
    }
    removeAttribute(k) {
      this.attributes.delete(k);
      if (k === "disabled") this.disabled = false;
    }
    getAttribute(k) {
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    focus() {}
    click() {
      if (this.disabled) return;
      this.dispatchEvent({
        type: "click",
        bubbles: true,
        target: this,
        currentTarget: this,
        preventDefault() {},
        stopPropagation() {},
      });
    }
  }

  class FakeIFrameElement extends FakeElement {}

  const fakeDoc = {
    nodeType: 9,
    title: "",
    activeElement: null,
    createElement(tag) {
      const el = new FakeElement(tag);
      el.ownerDocument = fakeDoc;
      return el;
    },
    createTextNode(v) {
      const t = new FakeText(v);
      t.ownerDocument = fakeDoc;
      return t;
    },
    createElementNS(_ns, tag) {
      return this.createElement(tag);
    },
    addEventListener() {},
    removeEventListener() {},
  };
  fakeDoc.documentElement = fakeDoc.createElement("html");
  fakeDoc.body = fakeDoc.createElement("body");
  fakeDoc.documentElement.appendChild(fakeDoc.body);

  const windowListeners = new Map();
  const fakeWindow = {
    document: fakeDoc,
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeIFrameElement,
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      windowListeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      const listeners = windowListeners.get(event.type);
      if (listeners) {
        for (const fn of listeners) fn(event);
      }
      return true;
    },
  };

  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    HTMLIFrameElement: globalThis.HTMLIFrameElement,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };

  globalThis.window = fakeWindow;
  globalThis.document = fakeDoc;
  globalThis.HTMLElement = FakeElement;
  globalThis.HTMLIFrameElement = FakeIFrameElement;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  function findAll(node, predicate, out = []) {
    if (predicate(node)) out.push(node);
    for (const child of node.childNodes || []) findAll(child, predicate, out);
    return out;
  }

  function restore() {
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.HTMLElement = prev.HTMLElement;
    globalThis.HTMLIFrameElement = prev.HTMLIFrameElement;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT;
  }

  return { fakeDoc, fakeWindow, findAll, restore };
}

test("QuarantineRecoveryDrawer requires inline confirmation before dismissing, keeps one prompt open, resets on Escape, and tracks async busy states", async () => {
  const { fakeDoc, fakeWindow, findAll, restore } = createMinimalDom();
  const { createRoot } = await import("react-dom/client");

  const dismissCalls = [];
  const retryCalls = [];
  let resolveRetryItem;
  let resolveRetryActive;
  let resolveDismissItem;
  let resolveDismissOrphaned;
  let closedCount = 0;

  const props = {
    open: true,
    onClose: () => {
      closedCount += 1;
    },
    classroomTitles: {
      "cls-bg": "Linear Algebra Week 4",
      "cls-deleted": "Distributed Systems Lab",
    },
    activeRetryableItems: [
      makeQuarantined({
        classroomId: "cls-active",
        id: "seg-active-1",
        offset_ms: 10000,
        status: 500,
      }),
    ],
    backgroundRetryableItems: [
      makeQuarantined({
        classroomId: "cls-bg",
        id: "seg-bg-1",
        offset_ms: 20000,
        status: 500,
      }),
    ],
    orphaned404Items: [
      makeQuarantined({
        classroomId: "cls-deleted",
        id: "seg-404-1",
        offset_ms: 30000,
        status: 404,
      }),
    ],
    onExportActiveClassroom: () => {},
    onRetryActiveGroup: () =>
      new Promise((resolve) => {
        resolveRetryActive = resolve;
      }),
    onExportBackgroundRetryable: () => {},
    onRetryBackgroundGroup: () => {},
    onExportOrphaned404: () => {},
    onDismissOrphaned404: () =>
      new Promise((resolve) => {
        resolveDismissOrphaned = resolve;
      }),
    onRetryItem: (segmentId, classroomId) => {
      retryCalls.push({ segmentId, classroomId });
      return new Promise((resolve) => {
        resolveRetryItem = resolve;
      });
    },
    onDismissItem: (segmentId, classroomId) => {
      dismissCalls.push({ segmentId, classroomId });
      return new Promise((resolve) => {
        resolveDismissItem = resolve;
      });
    },
  };

  const container = fakeDoc.createElement("div");
  fakeDoc.body.appendChild(container);
  const root = createRoot(container);

  const buttonsByText = (text) =>
    findAll(
      container,
      (n) => n.tagName === "BUTTON" && n.textContent.trim() === text,
    );
  const confirmBars = () =>
    findAll(
      container,
      (n) => n.tagName === "DIV" && n.getAttribute("role") === "alertdialog",
    );

  try {
    await act(async () => {
      root.render(React.createElement(QuarantineRecoveryDrawer, props));
    });

    // 1. Clicking 移除 opens inline confirmation without calling onDismissItem
    const removeButtons = buttonsByText("移除");
    assert.equal(removeButtons.length, 3);
    await act(async () => {
      removeButtons[0].click();
    });
    assert.equal(dismissCalls.length, 0);
    assert.equal(confirmBars().length, 1);

    // 2. Clicking 移除 on a second card replaces the first confirmation bar (only one open)
    const remainingRemoveButtons = buttonsByText("移除");
    assert.equal(remainingRemoveButtons.length, 2);
    await act(async () => {
      remainingRemoveButtons[0].click();
    });
    assert.equal(dismissCalls.length, 0);
    assert.equal(confirmBars().length, 1);

    // 3. Pressing Escape resets confirmation state and calls onClose
    await act(async () => {
      fakeWindow.dispatchEvent({ type: "keydown", key: "Escape" });
    });
    assert.equal(closedCount, 1);
    assert.equal(confirmBars().length, 0);

    // 4. Confirming removal enters busy state (disabled + aria-busy + 移除中…) and restores on settle
    await act(async () => {
      buttonsByText("移除")[2].click();
    });
    assert.equal(confirmBars().length, 1);
    const confirmRemoveBtn = buttonsByText("确认移除")[0];
    assert.ok(confirmRemoveBtn);
    await act(async () => {
      confirmRemoveBtn.click();
    });
    assert.deepEqual(dismissCalls, [
      { segmentId: "seg-404-1", classroomId: "cls-deleted" },
    ]);
    const busyRemoveBtns = buttonsByText("移除中…");
    assert.equal(busyRemoveBtns.length, 1);
    assert.equal(busyRemoveBtns[0].disabled, true);
    assert.equal(busyRemoveBtns[0].getAttribute("aria-busy"), "true");

    await act(async () => {
      resolveDismissItem();
    });
    assert.equal(confirmBars().length, 0);
    assert.equal(buttonsByText("移除中…").length, 0);

    // 5. Clicking 重试同步 enters busy state and restores on settle
    await act(async () => {
      buttonsByText("重试同步")[0].click();
    });
    assert.deepEqual(retryCalls, [
      { segmentId: "seg-active-1", classroomId: "cls-active" },
    ]);
    const busyRetryBtns = buttonsByText("重试中…");
    assert.equal(busyRetryBtns.length, 1);
    assert.equal(busyRetryBtns[0].disabled, true);
    assert.equal(busyRetryBtns[0].getAttribute("aria-busy"), "true");

    await act(async () => {
      resolveRetryItem();
    });
    assert.equal(buttonsByText("重试中…").length, 0);

    // 6. Clicking 全部重试 enters busy state and restores on settle
    await act(async () => {
      buttonsByText("全部重试")[0].click();
    });
    const busyGroupRetryBtns = buttonsByText("重试中…");
    assert.equal(busyGroupRetryBtns.length, 1);
    assert.equal(busyGroupRetryBtns[0].disabled, true);
    assert.equal(busyGroupRetryBtns[0].getAttribute("aria-busy"), "true");

    await act(async () => {
      resolveRetryActive();
    });
    assert.equal(buttonsByText("重试中…").length, 0);

    // 7. Batch 全部移除 -> 确认全部移除 enters busy state and restores on settle
    await act(async () => {
      buttonsByText("全部移除")[0].click();
    });
    assert.equal(confirmBars().length, 1);
    await act(async () => {
      buttonsByText("确认全部移除")[0].click();
    });
    const busyBatchRemoveBtns = buttonsByText("移除中…");
    assert.ok(busyBatchRemoveBtns.length >= 1);
    assert.equal(busyBatchRemoveBtns[0].disabled, true);
    assert.equal(busyBatchRemoveBtns[0].getAttribute("aria-busy"), "true");

    await act(async () => {
      resolveDismissOrphaned();
    });
    assert.equal(confirmBars().length, 0);
    assert.equal(buttonsByText("移除中…").length, 0);
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("app/page.tsx replaces stacked dead-letter-panel and duplicate sync-bar exports with recovery drawer", async () => {
  const [pageSource, cssSource] = await Promise.all([
    readFile(new URL("../app/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/globals.css", import.meta.url), "utf8"),
  ]);

  assert.doesNotMatch(pageSource, /className="dead-letter-panel"/);
  assert.doesNotMatch(cssSource, /\.dead-letter-panel\s*\{/);
  assert.match(pageSource, /c\.syncScope\.hasRetryableWork/);
  assert.match(pageSource, /管理异常分段/);
  assert.match(pageSource, /blockingUnsaved = c\.blockingUnsaved/);
});
