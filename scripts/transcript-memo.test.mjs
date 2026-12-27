import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  act,
  createElement as h,
  useCallback,
  useMemo,
  useRef,
  useState,
} from "react";
import ts from "typescript";

// Minimal DOM shim for React 19 createRoot in Node tests.
class FakeNode {
  constructor(nodeType, nodeName) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.childNodes = [];
    this.parentNode = null;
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
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) {
    this._listeners.get(type)?.delete(fn);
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
  set textContent(v) {
    this._v = String(v);
  }
}

class FakeElement extends FakeNode {
  constructor(tag) {
    super(1, tag.toUpperCase());
    this.tagName = tag.toUpperCase();
    this.attributes = {};
    this.style = {};
    this.namespaceURI = "http://www.w3.org/1999/xhtml";
    this.scrollTop = 0;
    this.clientHeight = 1600;
    this.scrollHeight = 1600;
  }
  setAttribute(k, v) {
    this.attributes[k] = String(v);
  }
  removeAttribute(k) {
    delete this.attributes[k];
  }
  getAttribute(k) {
    return this.attributes[k] ?? null;
  }
  getBoundingClientRect() {
    return { top: 0, left: 0, right: 800, bottom: 60, width: 800, height: 60 };
  }
}

class FakeIFrameElement extends FakeElement {
  constructor() {
    super("iframe");
  }
}

class FakeDocument extends FakeNode {
  constructor() {
    super(9, "#document");
    this.documentElement = this.createElement("html");
    this.body = this.createElement("body");
    this.documentElement.appendChild(this.body);
    this.defaultView = null;
  }
  createElement(tag) {
    const el = new FakeElement(tag);
    el.ownerDocument = this;
    return el;
  }
  createTextNode(v) {
    const t = new FakeText(v);
    t.ownerDocument = this;
    return t;
  }
  createComment(v) {
    const c = new FakeNode(8, "#comment");
    c.nodeValue = v;
    c.ownerDocument = this;
    return c;
  }
}

const doc = new FakeDocument();
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.window = globalThis;
globalThis.document = doc;
doc.defaultView = globalThis;
globalThis.Node = FakeNode;
globalThis.Element = FakeElement;
globalThis.HTMLElement = FakeElement;
globalThis.HTMLIFrameElement = FakeIFrameElement;
globalThis.Text = FakeText;
globalThis.ResizeObserver = class ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
};
globalThis.requestAnimationFrame = (cb) => {
  cb(0);
  return 0;
};
globalThis.cancelAnimationFrame = () => {};

const { createRoot } = await import("react-dom/client");

const reactUrl = import.meta.resolve("react");

function asDataUrl(code) {
  return "data:text/javascript;base64," + Buffer.from(code).toString("base64");
}

async function compileTsModule(relativePath, replacements = [], isTsx = false) {
  let source = await readFile(new URL(relativePath, import.meta.url), "utf8");
  source = source.replace(/^"use client";\s*/m, "");
  source = source.replaceAll('"react"', JSON.stringify(reactUrl));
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
  return asDataUrl(
    isTsx ? `import React from ${JSON.stringify(reactUrl)};\n${compiled}` : compiled,
  );
}

const classroomTypesUrl = await compileTsModule("../lib/classroom-types.ts");
const virtualListUrl = await compileTsModule("../lib/virtual-list.ts");

const stubClientUrl = asDataUrl(`
  export function toRecoveryError(err, fallback) {
    return { message: (err && err.message) || fallback || "error", retryable: true };
  }
  export async function api() { throw new Error("stub"); }
`);
const stubSegmentEditUrl = asDataUrl(`
  export const SEGMENT_ENGLISH_MAX_LENGTH = 4000;
  export const SEGMENT_CHINESE_MAX_LENGTH = 4000;
  export async function patchSegment() { throw new Error("stub"); }
  export async function requestSegmentRetranslation() { throw new Error("stub"); }
  export function resolveNextEditableTarget() { return null; }
`);

const useSegmentEditorUrl = await compileTsModule(
  "../hooks/use-segment-editor.ts",
  [
    ["@/lib/classroom-client", stubClientUrl],
    ["@/lib/classroom-types", classroomTypesUrl],
    ["@/lib/segment-edit", stubSegmentEditUrl],
  ],
);

globalThis.__transcriptRowRenderSpy = {
  total: 0,
  byId: new Map(),
  lastPropsById: new Map(),
  reset() {
    this.total = 0;
    this.byId.clear();
    this.lastPropsById.clear();
  },
};

const spyBilingualRowUrl = asDataUrl(`
  import React from ${JSON.stringify(reactUrl)};
  export function BilingualTranscriptRow(props) {
    const spy = globalThis.__transcriptRowRenderSpy;
    spy.total += 1;
    spy.byId.set(props.segment.id, (spy.byId.get(props.segment.id) || 0) + 1);
    spy.lastPropsById.set(props.segment.id, {
      editable: props.editable,
      speakerLabels: props.speakerLabels,
      availableSpeakers: props.availableSpeakers,
      onStartEdit: props.onStartEdit,
      chinese: props.segment.chinese,
    });
    return React.createElement(
      "div",
      { "data-row-id": props.segment.id, "data-editable": String(Boolean(props.editable)) },
      props.segment.english,
    );
  }
`);

const transcriptListUrl = await compileTsModule(
  "../components/transcript-list.tsx",
  [
    ["@/components/bilingual-transcript-row", spyBilingualRowUrl],
    ["@/lib/classroom-types", classroomTypesUrl],
    ["@/lib/segment-edit", stubSegmentEditUrl],
    ["@/hooks/use-segment-editor", useSegmentEditorUrl],
    ["@/lib/virtual-list", virtualListUrl],
  ],
  true,
);

const {
  EMPTY_SPEAKER_LABELS,
  EMPTY_AVAILABLE_SPEAKERS,
  serializeAvailableSpeakers,
  deserializeAvailableSpeakers,
} = await import(classroomTypesUrl);
const { useSegmentEditor } = await import(useSegmentEditorUrl);
const { TranscriptList } = await import(transcriptListUrl);

function makeSegments(count, speaker = "speaker_1") {
  return Array.from({ length: count }, (_, i) => ({
    id: `seg-${i}`,
    offset_ms: i * 1000,
    english: `Sentence ${i} in the lecture.`,
    chinese: `第 ${i} 句翻译。`,
    speaker,
  }));
}

test("shared speaker constants and serialized speaker arrays are frozen and referentially stable", () => {
  assert.equal(Object.isFrozen(EMPTY_SPEAKER_LABELS), true);
  assert.equal(Object.isFrozen(EMPTY_AVAILABLE_SPEAKERS), true);
  assert.deepEqual(EMPTY_SPEAKER_LABELS, {});
  assert.deepEqual(EMPTY_AVAILABLE_SPEAKERS, []);

  assert.equal(
    serializeAvailableSpeakers([], EMPTY_SPEAKER_LABELS),
    "",
  );
  assert.equal(
    deserializeAvailableSpeakers(""),
    EMPTY_AVAILABLE_SPEAKERS,
  );

  const key1 = serializeAvailableSpeakers(
    [
      { speaker: " speaker_1 " },
      { speaker: "speaker_2" },
      { speaker: "speaker_1" },
    ],
    { speaker_2: "TA", speaker_3: "Guest" },
  );
  const key2 = serializeAvailableSpeakers(
    [
      { speaker: "speaker_1" },
      { speaker: "speaker_2" },
      { speaker: "speaker_1" },
      { speaker: "speaker_2" },
    ],
    { speaker_2: "Renamed TA", speaker_3: "Guest" },
  );
  assert.equal(key1, key2);
  const list = deserializeAvailableSpeakers(key1);
  assert.deepEqual(list, ["speaker_1", "speaker_2", "speaker_3"]);
  assert.equal(Object.isFrozen(list), true);

  const keyReordered = serializeAvailableSpeakers(
    [{ speaker: "speaker_2" }, { speaker: "speaker_1" }],
    { speaker_3: "Guest" },
  );
  assert.notEqual(keyReordered, key1);
  assert.deepEqual(deserializeAvailableSpeakers(keyReordered), [
    "speaker_2",
    "speaker_1",
    "speaker_3",
  ]);
});

test("useClassroom and archive speaker prop derivation preserves references across routine updates and revision bumps", async () => {
  // Verify the actual source files wire up the shared constant and key-based memoization.
  const [classroomSrc, archiveSrc] = await Promise.all([
    readFile(new URL("../hooks/use-classroom.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/records/[id]/page.tsx", import.meta.url), "utf8"),
  ]);
  assert.match(classroomSrc, /EMPTY_SPEAKER_LABELS/);
  assert.match(classroomSrc, /serializeAvailableSpeakers/);
  assert.match(classroomSrc, /deserializeAvailableSpeakers/);
  assert.doesNotMatch(
    classroomSrc,
    /current\?\.speaker_labels\s*\?\?\s*\{\s*\}/,
  );
  assert.match(archiveSrc, /EMPTY_SPEAKER_LABELS/);
  assert.match(archiveSrc, /serializeAvailableSpeakers/);
  assert.match(archiveSrc, /deserializeAvailableSpeakers/);
  assert.doesNotMatch(
    archiveSrc,
    /data\?\.classroom\.speaker_labels\s*\?\?\s*\{\s*\}/,
  );

  // Live view simulation: advanceLocalSegmentsRevision + appending segments with existing speaker
  let liveApi;
  function LiveHarness() {
    const [demo] = useState(false);
    const [demoSpeakerLabels] = useState(EMPTY_SPEAKER_LABELS);
    const [current, setCurrent] = useState({
      id: "cls-1",
      title: "Lecture 1",
      created_at: "2026-01-01T00:00:00Z",
      notes: "",
      revision: 1,
      segments_revision: 1,
      speaker_labels: undefined,
    });
    const [segments, setSegments] = useState(() => makeSegments(3, "speaker_1"));

    const hasCurrentClassroom = Boolean(current);
    const currentSpeakerLabels = current?.speaker_labels;
    const speakerLabels = useMemo(
      () =>
        demo && !hasCurrentClassroom
          ? demoSpeakerLabels
          : (currentSpeakerLabels ?? EMPTY_SPEAKER_LABELS),
      [demo, hasCurrentClassroom, demoSpeakerLabels, currentSpeakerLabels],
    );
    const availableSpeakersKey = useMemo(
      () => serializeAvailableSpeakers(segments, speakerLabels),
      [segments, speakerLabels],
    );
    const availableSpeakers = useMemo(
      () => deserializeAvailableSpeakers(availableSpeakersKey),
      [availableSpeakersKey],
    );

    liveApi = {
      speakerLabels,
      availableSpeakers,
      bumpRevision: () =>
        setCurrent((prev) => ({
          ...prev,
          segments_revision: (prev.segments_revision ?? 0) + 1,
        })),
      appendSegment: (seg) => setSegments((prev) => [...prev, seg]),
      updateTranslation: (idx, chinese) =>
        setSegments((prev) =>
          prev.map((s, i) => (i === idx ? { ...s, chinese } : s)),
        ),
    };
    return h("div", null, `${segments.length}`);
  }

  const container = doc.createElement("div");
  const root = createRoot(container);
  await act(async () => {
    root.render(h(LiveHarness));
  });

  const initialLabels = liveApi.speakerLabels;
  const initialSpeakers = liveApi.availableSpeakers;
  assert.equal(initialLabels, EMPTY_SPEAKER_LABELS);
  assert.deepEqual(initialSpeakers, ["speaker_1"]);

  // Save-queue ack bumping segments_revision with undefined speaker_labels
  await act(async () => {
    liveApi.bumpRevision();
  });
  assert.equal(liveApi.speakerLabels, initialLabels);
  assert.equal(liveApi.availableSpeakers, initialSpeakers);

  // Append segment with existing speaker ID
  await act(async () => {
    liveApi.appendSegment({
      id: "seg-3",
      offset_ms: 3000,
      english: "Another sentence.",
      chinese: "另一句话。",
      speaker: "speaker_1",
    });
  });
  assert.equal(liveApi.speakerLabels, initialLabels);
  assert.equal(liveApi.availableSpeakers, initialSpeakers);

  // Update translation on existing segment
  await act(async () => {
    liveApi.updateTranslation(0, "更新后的翻译。");
  });
  assert.equal(liveApi.speakerLabels, initialLabels);
  assert.equal(liveApi.availableSpeakers, initialSpeakers);

  // Append segment with NEW speaker ID -> new reference with updated order
  await act(async () => {
    liveApi.appendSegment({
      id: "seg-4",
      offset_ms: 4000,
      english: "Student question.",
      chinese: "学生提问。",
      speaker: "speaker_2",
    });
  });
  assert.notEqual(liveApi.availableSpeakers, initialSpeakers);
  assert.deepEqual(liveApi.availableSpeakers, ["speaker_1", "speaker_2"]);

  await act(async () => {
    root.unmount();
  });

  // Archive view simulation: editing a segment preserves speakerLabels and availableSpeakers
  let archiveApi;
  function ArchiveHarness() {
    const [data, setData] = useState({
      classroom: {
        id: "cls-archive",
        title: "Archived",
        created_at: "2026-01-01T00:00:00Z",
        notes: "",
        revision: 1,
        speaker_labels: undefined,
      },
      segments: makeSegments(4, "speaker_1"),
      analyses: [],
      nextCursor: null,
    });
    const rawSegments = data?.segments;
    const speakerLabels = useMemo(
      () => data?.classroom.speaker_labels ?? EMPTY_SPEAKER_LABELS,
      [data?.classroom.speaker_labels],
    );
    const availableSpeakersKey = useMemo(
      () => serializeAvailableSpeakers(rawSegments, speakerLabels),
      [rawSegments, speakerLabels],
    );
    const availableSpeakers = useMemo(
      () => deserializeAvailableSpeakers(availableSpeakersKey),
      [availableSpeakersKey],
    );

    archiveApi = {
      speakerLabels,
      availableSpeakers,
      editSegment: (idx, chinese) =>
        setData((prev) => ({
          ...prev,
          segments: prev.segments.map((s, i) =>
            i === idx ? { ...s, chinese } : s,
          ),
        })),
    };
    return h("div", null, `${rawSegments.length}`);
  }

  const archiveContainer = doc.createElement("div");
  const archiveRoot = createRoot(archiveContainer);
  await act(async () => {
    archiveRoot.render(h(ArchiveHarness));
  });

  const archiveInitialLabels = archiveApi.speakerLabels;
  const archiveInitialSpeakers = archiveApi.availableSpeakers;
  assert.equal(archiveInitialLabels, EMPTY_SPEAKER_LABELS);

  await act(async () => {
    archiveApi.editSegment(1, "归档更新翻译。");
  });
  assert.equal(archiveApi.speakerLabels, archiveInitialLabels);
  assert.equal(archiveApi.availableSpeakers, archiveInitialSpeakers);

  await act(async () => {
    archiveRoot.unmount();
  });
});

test("useSegmentEditor keeps startEdit reference stable across unpersisted/refining Set updates and checks refs at click time", async () => {
  const segments = makeSegments(3, "speaker_1");
  const noopOptimistic = () => () => {};
  const noopAsync = async () => {};
  const settings = {
    translationProvider: "deepseek",
    deepseekKey: "",
    openaiKey: "",
    geminiKey: "",
    translationModel: "deepseek-flash",
  };

  let api;
  function EditorHarness() {
    const [enabled, setEnabled] = useState(true);
    const [classroomId, setClassroomId] = useState("cls-live");
    const [unpersistedIds, setUnpersistedIds] = useState(
      () => new Set(["seg-1"]),
    );
    const [refiningIds, setRefiningIds] = useState(() => new Set(["seg-2"]));

    const canEditLiveSegment = useCallback(
      (segment) => {
        if (unpersistedIds.has(segment.id)) return false;
        if (refiningIds.has(segment.id)) return false;
        return true;
      },
      [unpersistedIds, refiningIds],
    );

    const editor = useSegmentEditor({
      classroomId,
      visibleSegments: segments,
      showTranslation: true,
      enabled,
      canEditSegment: canEditLiveSegment,
      settings,
      onApplyOptimistic: noopOptimistic,
      onCommitSuccess: noopAsync,
      onRefreshOnConflict: async () => ({
        segmentsRevision: 1,
        segments,
      }),
    });

    api = {
      editor,
      setEnabled,
      setClassroomId,
      setUnpersistedIds,
      setRefiningIds,
    };
    return h("div", null, editor.activeEdit?.segmentId ?? "idle");
  }

  const container = doc.createElement("div");
  const root = createRoot(container);
  await act(async () => {
    root.render(h(EditorHarness));
  });

  const initialStartEdit = api.editor.startEdit;
  assert.equal(api.editor.isSegmentEditable(segments[0]), true);
  assert.equal(api.editor.isSegmentEditable(segments[1]), false);
  assert.equal(api.editor.isSegmentEditable(segments[2]), false);

  // Clicking unpersisted seg-1 or refining seg-2 must NOT open editor
  await act(async () => {
    api.editor.startEdit(segments[1], "english", 0);
  });
  assert.equal(api.editor.activeEdit, null);

  await act(async () => {
    api.editor.startEdit(segments[2], "chinese", 0);
  });
  assert.equal(api.editor.activeEdit, null);

  // Save-queue ack clears seg-1 from unpersistedSegmentIds -> startEdit ref MUST stay identical
  await act(async () => {
    api.setUnpersistedIds(new Set());
  });
  assert.equal(api.editor.startEdit, initialStartEdit);
  assert.equal(api.editor.isSegmentEditable(segments[1]), true);
  assert.equal(api.editor.isSegmentEditable(segments[2]), false);

  // Clicking seg-1 now opens editor via the SAME startEdit function reference
  await act(async () => {
    initialStartEdit(segments[1], "english", 3);
  });
  assert.equal(api.editor.activeEdit?.segmentId, "seg-1");
  assert.equal(api.editor.activeEdit?.field, "english");

  // Cancel edit, clear refiningIds -> startEdit ref STILL identical
  await act(async () => {
    api.editor.cancelEdit();
    api.setRefiningIds(new Set());
  });
  assert.equal(api.editor.startEdit, initialStartEdit);
  assert.equal(api.editor.isSegmentEditable(segments[2]), true);

  // Clicking seg-2 now opens editor
  await act(async () => {
    initialStartEdit(segments[2], "chinese", 0);
  });
  assert.equal(api.editor.activeEdit?.segmentId, "seg-2");

  // Disabling editor prevents startEdit from opening (checked via enabledRef)
  await act(async () => {
    api.editor.cancelEdit();
    api.setEnabled(false);
  });
  assert.equal(api.editor.startEdit, initialStartEdit);
  await act(async () => {
    initialStartEdit(segments[0], "english", 0);
  });
  assert.equal(api.editor.activeEdit, null);

  // Re-enabling but clearing classroomId prevents startEdit (checked via classroomIdRef)
  await act(async () => {
    api.setEnabled(true);
    api.setClassroomId(null);
  });
  assert.equal(api.editor.startEdit, initialStartEdit);
  await act(async () => {
    initialStartEdit(segments[0], "english", 0);
  });
  assert.equal(api.editor.activeEdit, null);

  await act(async () => {
    root.unmount();
  });
});

test("60-update live simulation benchmark on 24 visible TranscriptList rows: 60 total row renders (0 redundant)", async () => {
  const VISIBLE_ROWS = 24;
  const TOTAL_UPDATES = 60;
  const noopOptimistic = () => () => {};
  const noopAsync = async () => {};
  const settings = {
    translationProvider: "deepseek",
    deepseekKey: "",
    openaiKey: "",
    geminiKey: "",
    translationModel: "deepseek-flash",
  };

  let sim;
  function LiveTranscriptBenchmark() {
    const scrollContainerRef = useRef(null);
    const [current, setCurrent] = useState({
      id: "cls-bench",
      title: "Benchmark Lecture",
      created_at: "2026-01-01T00:00:00Z",
      notes: "",
      revision: 1,
      segments_revision: 1,
      speaker_labels: undefined,
    });
    const [segments, setSegments] = useState(() =>
      makeSegments(VISIBLE_ROWS, "speaker_1"),
    );
    const [unpersistedIds, setUnpersistedIds] = useState(() => new Set());
    const [refiningIds, setRefiningIds] = useState(() => new Set());

    const hasCurrentClassroom = Boolean(current);
    const currentSpeakerLabels = current?.speaker_labels;
    const speakerLabels = useMemo(
      () =>
        !hasCurrentClassroom
          ? EMPTY_SPEAKER_LABELS
          : (currentSpeakerLabels ?? EMPTY_SPEAKER_LABELS),
      [hasCurrentClassroom, currentSpeakerLabels],
    );
    const availableSpeakersKey = useMemo(
      () => serializeAvailableSpeakers(segments, speakerLabels),
      [segments, speakerLabels],
    );
    const availableSpeakers = useMemo(
      () => deserializeAvailableSpeakers(availableSpeakersKey),
      [availableSpeakersKey],
    );

    const canEditLiveSegment = useCallback(
      (segment) => {
        if (unpersistedIds.has(segment.id)) return false;
        if (refiningIds.has(segment.id)) return false;
        return true;
      },
      [unpersistedIds, refiningIds],
    );

    const noopRefreshOnConflict = useCallback(
      async () => ({
        segmentsRevision: 1,
        segments: [],
      }),
      [],
    );

    const segmentEditor = useSegmentEditor({
      classroomId: current.id,
      visibleSegments: segments,
      showTranslation: true,
      enabled: true,
      canEditSegment: canEditLiveSegment,
      settings,
      onApplyOptimistic: noopOptimistic,
      onCommitSuccess: noopAsync,
      onRefreshOnConflict: noopRefreshOnConflict,
    });

    sim = {
      speakerLabels,
      availableSpeakers,
      segmentEditor,
      applyLiveTick(tick) {
        const targetIndex = tick % VISIBLE_ROWS;
        const targetId = `seg-${targetIndex}`;
        // Every tick mutates 1 row's translation, bumps segments_revision (like
        // advanceLocalSegmentsRevision on save-queue ack), and rotates queue Sets.
        setCurrent((prev) => ({
          ...prev,
          segments_revision: (prev.segments_revision ?? 0) + 1,
        }));
        setSegments((prev) =>
          prev.map((seg, i) =>
            i === targetIndex
              ? { ...seg, chinese: `第 ${targetIndex} 句实时翻译 #${tick}` }
              : seg,
          ),
        );
        // Toggle unpersisted/refining Sets on every tick so canEditLiveSegment
        // gets a fresh reference every time; only targetId changes editability
        // on even ticks (no extra row flips).
        setUnpersistedIds(tick % 2 === 0 ? new Set([targetId]) : new Set());
        setRefiningIds(new Set());
      },
      applyQueueAckOnly(tick) {
        // Pure save-queue ack: bumps revision and allocates fresh empty Sets,
        // without changing any segment object or editability boolean.
        setCurrent((prev) => ({
          ...prev,
          segments_revision: (prev.segments_revision ?? 0) + 1 + tick * 0,
        }));
        setUnpersistedIds(new Set());
        setRefiningIds(new Set());
      },
    };

    return h(
      "div",
      { ref: scrollContainerRef },
      h(TranscriptList, {
        segments,
        showTranslation: true,
        scrollContainerRef,
        variant: "live",
        segmentEditor,
        speakerLabels,
        availableSpeakers,
        speakerEditable: true,
      }),
    );
  }

  const container = doc.createElement("div");
  const root = createRoot(container);
  await act(async () => {
    root.render(h(LiveTranscriptBenchmark));
  });

  // Confirm all 24 rows mounted initially
  assert.equal(globalThis.__transcriptRowRenderSpy.total, VISIBLE_ROWS);
  const baseLabels = sim.speakerLabels;
  const baseSpeakers = sim.availableSpeakers;
  const baseStartEdit = sim.segmentEditor.startEdit;

  // Reset spy before running the 60-update live simulation benchmark
  globalThis.__transcriptRowRenderSpy.reset();

  let totalRowRenders = 0;
  let redundantRowRenders = 0;

  for (let tick = 0; tick < TOTAL_UPDATES; tick++) {
    const targetIndex = tick % VISIBLE_ROWS;
    const targetId = `seg-${targetIndex}`;

    globalThis.__transcriptRowRenderSpy.reset();

    await act(async () => {
      sim.applyQueueAckOnly(tick);
    });
    // Pure queue ack with unchanged row props must cause 0 row renders.
    assert.equal(
      globalThis.__transcriptRowRenderSpy.total,
      0,
      `Tick ${tick} queue-ack-only should trigger 0 row renders`,
    );

    // Perform the 1-row live translation update + revision bump + fresh Sets.
    await act(async () => {
      sim.applyLiveTick(tick);
      sim.applyQueueAckOnly(tick);
    });

    assert.equal(sim.speakerLabels, baseLabels);
    assert.equal(sim.availableSpeakers, baseSpeakers);
    assert.equal(sim.segmentEditor.startEdit, baseStartEdit);

    totalRowRenders += globalThis.__transcriptRowRenderSpy.total;
    for (const [renderedId, count] of globalThis.__transcriptRowRenderSpy.byId) {
      if (renderedId !== targetId) {
        redundantRowRenders += count;
      } else if (count > 1) {
        redundantRowRenders += count - 1;
      }
    }
  }

  assert.equal(
    totalRowRenders,
    TOTAL_UPDATES,
    `Expected exactly ${TOTAL_UPDATES} total row renders across ${TOTAL_UPDATES} live updates, got ${totalRowRenders}`,
  );
  assert.equal(
    redundantRowRenders,
    0,
    `Expected 0 redundant row renders, got ${redundantRowRenders}`,
  );

  // Verify reactive `editable` prop updates ONLY the affected row when
  // unpersistedSegmentIds changes, while startEdit stays identical.
  globalThis.__transcriptRowRenderSpy.reset();
  await act(async () => {
    sim.applyLiveTick(0); // marks seg-0 unpersisted & updates seg-0 chinese
  });
  assert.equal(globalThis.__transcriptRowRenderSpy.total, 1);
  assert.equal(globalThis.__transcriptRowRenderSpy.byId.get("seg-0"), 1);
  assert.equal(
    globalThis.__transcriptRowRenderSpy.lastPropsById.get("seg-0")?.editable,
    false,
  );
  assert.equal(sim.segmentEditor.startEdit, baseStartEdit);

  // Clearing unpersistedSegmentIds flips ONLY seg-0 back to editable=true
  globalThis.__transcriptRowRenderSpy.reset();
  await act(async () => {
    sim.applyQueueAckOnly(1);
  });
  assert.equal(globalThis.__transcriptRowRenderSpy.total, 1);
  assert.equal(globalThis.__transcriptRowRenderSpy.byId.get("seg-0"), 1);
  assert.equal(
    globalThis.__transcriptRowRenderSpy.lastPropsById.get("seg-0")?.editable,
    true,
  );

  await act(async () => {
    root.unmount();
  });
});
