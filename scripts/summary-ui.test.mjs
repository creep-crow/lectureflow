import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import ts from "typescript";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const reactUrl = import.meta.resolve("react");
const lucideUrl = import.meta.resolve("lucide-react");

function asModule(code) {
  return "data:text/javascript;base64," + Buffer.from(code).toString("base64");
}

async function compileModule(relativePath, replacements = [], isTsx = false) {
  let source = await readFile(path.join(root, relativePath), "utf8");
  if (isTsx) {
    source = source.replace(/^"use client";\s*/m, "");
    source = source.replaceAll('"react"', JSON.stringify(reactUrl));
    source = source.replaceAll('"lucide-react"', JSON.stringify(lucideUrl));
  } else {
    source = source.replace(/^"use client";\s*/m, "");
    source = source.replaceAll('"react"', JSON.stringify(reactUrl));
  }
  for (const [pattern, replacement] of replacements) {
    source = source.replaceAll(pattern, replacement);
  }
  const output = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
      ...(isTsx ? { jsx: ts.JsxEmit.React } : {}),
    },
  }).outputText.replace(
    'from "zod"',
    `from ${JSON.stringify(import.meta.resolve("zod"))}`,
  );
  return isTsx
    ? `import React from ${JSON.stringify(reactUrl)};\n${output}`
    : output;
}

function createFakeDom() {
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
      this.value = "";
      this.selected = false;
      this.defaultSelected = false;
    }
    get options() {
      const out = [];
      const walk = (n) => {
        for (const c of n.childNodes || []) {
          if (c.tagName === "OPTION") out.push(c);
          else walk(c);
        }
      };
      walk(this);
      return out;
    }
    setAttribute(k, v) {
      const val = String(v);
      this.attributes.set(k, val);
      if (k === "class") this.className = val;
      if (k === "disabled") this.disabled = true;
      if (k === "value") this.value = val;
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

  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    HTMLIFrameElement: globalThis.HTMLIFrameElement,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
    localStorage: globalThis.localStorage,
    fetch: globalThis.fetch,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
  };

  globalThis.window = {
    document: fakeDoc,
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeIFrameElement,
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.document = fakeDoc;
  globalThis.HTMLElement = FakeElement;
  globalThis.HTMLIFrameElement = FakeIFrameElement;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.localStorage = {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
  };
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id);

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
    globalThis.localStorage = prev.localStorage;
    globalThis.fetch = prev.fetch;
    globalThis.requestAnimationFrame = prev.requestAnimationFrame;
    globalThis.cancelAnimationFrame = prev.cancelAnimationFrame;
  }

  return { fakeDoc, findAll, restore };
}

const abortableSleepUrl = asModule(
  await compileModule("lib/abortable-sleep.ts"),
);
const classroomTypesUrl = asModule(await compileModule("lib/classroom-types.ts"));
const classroomPollingUrl = asModule(
  await compileModule("lib/classroom-polling.ts"),
);
const semanticTranslationUrl = asModule(
  await compileModule("lib/semantic-translation.ts", [
    ['from "./classroom-types"', `from ${JSON.stringify(classroomTypesUrl)}`],
  ]),
);
const classroomClientUrl = asModule(
  await compileModule("lib/classroom-client.ts", [
    ['from "./abortable-sleep"', `from ${JSON.stringify(abortableSleepUrl)}`],
    ['from "./classroom-types"', `from ${JSON.stringify(classroomTypesUrl)}`],
    ['from "./classroom-polling"', `from ${JSON.stringify(classroomPollingUrl)}`],
    [
      'from "./semantic-translation"',
      `from ${JSON.stringify(semanticTranslationUrl)}`,
    ],
  ]),
);
const translationConfigUrl = asModule(
  await compileModule("lib/translation-config.ts"),
);
const connectionPreferencesUrl = asModule(
  await compileModule("lib/connection-preferences.ts", [
    [
      'from "./translation-config"',
      `from ${JSON.stringify(translationConfigUrl)}`,
    ],
  ]),
);
const summaryMarkdownUrl = asModule(
  await compileModule("lib/summary-markdown.ts"),
);
const transcriptSearchUrl = asModule(
  await compileModule("lib/transcript-search.ts", [
    [
      'from "@/lib/summary-markdown"',
      `from ${JSON.stringify(summaryMarkdownUrl)}`,
    ],
  ]),
);
const transcriptScrollUrl = asModule(
  await compileModule("lib/transcript-scroll.ts"),
);
const transcriptAnnouncementUrl = asModule(
  await compileModule("lib/transcript-announcement.ts"),
);
const navigationGuardUrl = asModule(
  await compileModule("lib/navigation-guard.ts"),
);
const reauthUrl = asModule(await compileModule("lib/reauth.ts"));

const summaryClientHarness = {
  summarizeCalls: [],
  summarizeImpl: async () => ({
    id: "ana-new",
    classroom_id: "cls-a",
    title: "新总结",
    content: "## 核心概念\n- 测试 [00:10]",
    created_at: "2026-01-01T00:10:00Z",
  }),
};
globalThis.__summaryUiTestHarness = summaryClientHarness;

const summaryClientMockUrl = asModule(`
  export function hasConfiguredSummaryKey(settings, configured) {
    return Boolean(settings.deepseekKey || (settings.translationKeys && settings.translationKeys.length) || configured.deepseek);
  }
  export function isAbortError(err) {
    return Boolean(err && typeof err === "object" && err.name === "AbortError");
  }
  export async function summarizeClassroom(options) {
    globalThis.__summaryUiTestHarness.summarizeCalls.push(options);
    return globalThis.__summaryUiTestHarness.summarizeImpl(options);
  }
`);

const summaryTemplatesUrl = asModule(
  await compileModule("lib/summary-templates.ts"),
);
const useSummaryTemplatesUrl = asModule(
  await compileModule("hooks/use-summary-templates.ts", [
    ['"@/lib/summary-templates"', JSON.stringify(summaryTemplatesUrl)],
  ]),
);
const summaryAlertDialogShimUrl = asModule(`
  import React, { createContext, useContext } from ${JSON.stringify(reactUrl)};
  const Ctx = createContext({ open: false, onOpenChange: () => {} });
  export function AlertDialog({ open = false, onOpenChange = () => {}, children }) {
    return React.createElement(Ctx.Provider, { value: { open, onOpenChange } }, children);
  }
  export function AlertDialogTrigger({ asChild, children }) {
    const { onOpenChange } = useContext(Ctx);
    if (asChild && React.isValidElement(children)) {
      const origOnClick = children.props?.onClick;
      return React.cloneElement(children, {
        onClick: (e) => {
          origOnClick?.(e);
          if (!e?.defaultPrevented) onOpenChange(true);
        },
      });
    }
    return React.createElement("button", { type: "button", onClick: () => onOpenChange(true) }, children);
  }
  export function AlertDialogContent({ children, ...props }) {
    const { open, onOpenChange } = useContext(Ctx);
    if (!open) return null;
    return React.createElement(
      "div",
      {
        role: "alertdialog",
        "data-slot": "alert-dialog-content",
        onKeyDown: (e) => {
          if (e?.key === "Escape") onOpenChange(false);
        },
        ...props,
      },
      children,
    );
  }
  export function AlertDialogHeader({ children, ...props }) {
    return React.createElement("div", { "data-slot": "alert-dialog-header", ...props }, children);
  }
  export function AlertDialogFooter({ children, ...props }) {
    return React.createElement("div", { "data-slot": "alert-dialog-footer", ...props }, children);
  }
  export function AlertDialogTitle({ children, ...props }) {
    return React.createElement("h2", { "data-slot": "alert-dialog-title", ...props }, children);
  }
  export function AlertDialogDescription({ children, ...props }) {
    return React.createElement("p", { "data-slot": "alert-dialog-description", ...props }, children);
  }
  export function AlertDialogCancel({ children, onClick, disabled, ...props }) {
    const { onOpenChange } = useContext(Ctx);
    return React.createElement(
      "button",
      {
        type: "button",
        "data-slot": "alert-dialog-cancel",
        disabled,
        onClick: (e) => {
          onClick?.(e);
          if (!e?.defaultPrevented) onOpenChange(false);
        },
        ...props,
      },
      children,
    );
  }
  export function AlertDialogAction({ children, onClick, disabled, ...props }) {
    const { onOpenChange } = useContext(Ctx);
    return React.createElement(
      "button",
      {
        type: "button",
        "data-slot": "alert-dialog-action",
        disabled,
        onClick: (e) => {
          onClick?.(e);
          if (!e?.defaultPrevented) onOpenChange(false);
        },
        ...props,
      },
      children,
    );
  }
`);
const summaryButtonShimUrl = asModule(`
  export function buttonVariants({ variant = "default" } = {}) {
    return "btn-" + variant;
  }
`);
const summaryDialogShimUrl = asModule(`
  import React from ${JSON.stringify(reactUrl)};
  export function Dialog({ open = true, children }) {
    return open ? React.createElement("div", { "data-dialog": "true" }, children) : null;
  }
  export function DialogContent({ children, className }) {
    return React.createElement("div", { className }, children);
  }
  export function DialogTitle({ children, className }) {
    return React.createElement("h2", { className }, children);
  }
  export function DialogDescription({ children, className }) {
    return React.createElement("p", { className }, children);
  }
`);

const useClassroomSummaryUrl = asModule(
  await compileModule("hooks/use-classroom-summary.ts", [
    ['"@/lib/classroom-types"', JSON.stringify(classroomTypesUrl)],
    ['"@/lib/classroom-client"', JSON.stringify(classroomClientUrl)],
    ['"@/lib/summary-client"', JSON.stringify(summaryClientMockUrl)],
    ['"@/lib/summary-templates"', JSON.stringify(summaryTemplatesUrl)],
  ]),
);

const summaryPanelActionsUrl = asModule(
  await compileModule(
    "components/summary-panel-actions.tsx",
    [
      ['"@/components/ui/alert-dialog"', JSON.stringify(summaryAlertDialogShimUrl)],
      ['"@/components/ui/button"', JSON.stringify(summaryButtonShimUrl)],
      ['"@/components/ui/dialog"', JSON.stringify(summaryDialogShimUrl)],
      ['"@/lib/classroom-client"', JSON.stringify(classroomClientUrl)],
      ['"@/lib/summary-templates"', JSON.stringify(summaryTemplatesUrl)],
      ['"@/hooks/use-summary-templates"', JSON.stringify(useSummaryTemplatesUrl)],
      [
        '"@/hooks/use-classroom-summary"',
        JSON.stringify(useClassroomSummaryUrl),
      ],
    ],
    true,
  ),
);

const {
  useClassroomSummary,
  NOTES_SYNC_BLOCKED_CODE,
  NOTES_SYNC_BLOCKED_MESSAGE,
} = await import(useClassroomSummaryUrl);
const { SUMMARY_DATA_DISCLOSURE, SummaryActionControls } = await import(
  summaryPanelActionsUrl
);
const summaryTemplatesMod = await import(summaryTemplatesUrl);

const baseSettings = {
  geminiKey: "gk",
  deepseekKey: "sk-test",
  translationKeys: ["sk-test"],
  translationConcurrency: 2,
  translationStream: false,
  translationThinking: false,
  translationThinkingControl: false,
  translationUrl: "https://api.deepseek.com",
  translationProtocol: "deepseek",
  liveModel: "gemini-3.5-transcribe-live",
  translationModel: "deepseek-flash",
  deviceId: "",
  mode: "live",
  chunkModel: "gemini-3.5-transcribe",
};

test("useClassroomSummary blocks generation when onBeforeGenerate returns false or rejects", async () => {
  const { fakeDoc, restore } = createFakeDom();
  const { createRoot } = await import("react-dom/client");
  summaryClientHarness.summarizeCalls = [];

  let latestHook = null;
  let flushBehavior = async () => false;

  function Harness({ classroomId }) {
    latestHook = useClassroomSummary({
      classroomId,
      canGenerate: true,
      settings: baseSettings,
      configured: { deepseek: true },
      onBeforeGenerate: () => flushBehavior(),
      onAnalysisSaved: () => {},
    });
    return null;
  }

  const container = fakeDoc.createElement("div");
  fakeDoc.body.appendChild(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(React.createElement(Harness, { classroomId: "cls-a" }));
    });

    // Case 1: flush returns false (e.g. notes conflict)
    await act(async () => {
      await latestHook.start();
    });
    assert.equal(summaryClientHarness.summarizeCalls.length, 0);
    assert.equal(latestHook.generating, false);
    assert.equal(latestHook.error?.code, NOTES_SYNC_BLOCKED_CODE);
    assert.equal(latestHook.error?.message, NOTES_SYNC_BLOCKED_MESSAGE);

    // Case 2: flush rejects
    flushBehavior = async () => {
      throw new Error("网络连接中断");
    };
    await act(async () => {
      await latestHook.start();
    });
    assert.equal(summaryClientHarness.summarizeCalls.length, 0);
    assert.equal(latestHook.generating, false);
    assert.equal(latestHook.error?.code, NOTES_SYNC_BLOCKED_CODE);
    assert.match(latestHook.error?.message ?? "", /网络连接中断/);
    assert.match(latestHook.error?.message ?? "", /我的笔记/);
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("useClassroomSummary resets generating state across A -> B -> A classroom switches", async () => {
  const { fakeDoc, restore } = createFakeDom();
  const { createRoot } = await import("react-dom/client");
  summaryClientHarness.summarizeCalls = [];

  let latestHook = null;
  const saved = [];
  let firstSignal = null;
  let callIndex = 0;

  summaryClientHarness.summarizeImpl = ({ classroomId, signal }) => {
    callIndex += 1;
    if (callIndex === 1) {
      firstSignal = signal;
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    }
    return Promise.resolve({
      id: `ana-${callIndex}`,
      classroom_id: classroomId,
      title: "重新生成的总结",
      content: "## 概要\n- OK [00:05]",
      created_at: "2026-01-01T00:12:00Z",
    });
  };

  function Harness({ classroomId }) {
    latestHook = useClassroomSummary({
      classroomId,
      canGenerate: true,
      settings: baseSettings,
      configured: { deepseek: true },
      onBeforeGenerate: async () => true,
      onAnalysisSaved: (a) => saved.push(a),
    });
    return null;
  }

  const container = fakeDoc.createElement("div");
  fakeDoc.body.appendChild(container);
  const root = createRoot(container);

  try {
    // Mount classroom A and start generation
    await act(async () => {
      root.render(React.createElement(Harness, { classroomId: "cls-a" }));
    });
    let startPromise;
    await act(async () => {
      startPromise = latestHook.start();
    });
    assert.equal(latestHook.generating, true);
    assert.equal(firstSignal?.aborted, false);

    // Switch A -> B: aborts A and resets generating state
    await act(async () => {
      root.render(React.createElement(Harness, { classroomId: "cls-b" }));
    });
    await startPromise;
    assert.equal(firstSignal?.aborted, true);
    assert.equal(latestHook.generating, false);

    // Switch B -> A: A must NOT be permanently busy
    await act(async () => {
      root.render(React.createElement(Harness, { classroomId: "cls-a" }));
    });
    assert.equal(latestHook.generating, false);

    // Starting a new generation on A succeeds cleanly
    await act(async () => {
      await latestHook.start();
    });
    assert.equal(latestHook.generating, false);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].classroom_id, "cls-a");
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("archived record view blocks summary generation when notes.flush() returns false or rejects and discloses data usage", async () => {
  const { fakeDoc, findAll, restore } = createFakeDom();
  const { createRoot } = await import("react-dom/client");
  summaryClientHarness.summarizeCalls = [];
  summaryClientHarness.summarizeImpl = async ({ classroomId }) => ({
    id: "ana-record-1",
    classroom_id: classroomId,
    title: "归档课堂总结",
    content: "## 要点\n- 内容 [00:12]",
    created_at: "2026-01-01T00:20:00Z",
  });

  let flushMode = "false";
  let flushCalls = 0;
  let mcpOpened = 0;

  globalThis.__recordViewTest = {
    async flush() {
      flushCalls += 1;
      if (flushMode === "false") return false;
      if (flushMode === "reject") throw new Error("保存笔记超时");
      return true;
    },
    onMcpOpen() {
      mcpOpened += 1;
    },
  };

  globalThis.fetch = async (url) => {
    if (String(url).includes("/api/config")) {
      return new Response(JSON.stringify({ gemini: true, deepseek: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("{}", { status: 200 });
  };

  const nextNavShimUrl = asModule(`export function useParams() { return { id: "cls-rec-1" }; }`);
  const linkShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export default function Link({ children, href, className }) {
      return React.createElement("a", { href, className }, children);
    }
  `);
  const shellShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function RecordsShell({ children }) { return React.createElement("div", null, children); }
  `);
  const switchShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function Switch() { return React.createElement("button", { type: "button" }); }
  `);
  const dialogShimUrl = asModule(`
    export function Dialog({ children }) { return children || null; }
    export function DialogContent({ children }) { return children || null; }
  `);
  const connectionSettingsShimUrl = asModule(`export function ConnectionSettings() { return null; }`);
  const mcpDialogShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function McpSummaryDialog({ open }) {
      if (open) globalThis.__recordViewTest.onMcpOpen();
      return open ? React.createElement("div", { "data-mcp-open": "true" }, "MCP Dialog") : null;
    }
  `);
  const notesEditorShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function NotesEditor() { return React.createElement("div", { className: "notes-stub" }); }
  `);
  const recoveryBannerShimUrl = asModule(`export function RecoveryBanner() { return null; }`);
  const summaryMarkdownShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function SummaryMarkdown({ content }) { return React.createElement("div", null, content); }
  `);
  const summaryCardUrl = asModule(
    await compileModule(
      "components/summary-card.tsx",
      [
        ['"@/components/summary-markdown"', JSON.stringify(summaryMarkdownShimUrl)],
        ['"@/lib/transcript-search"', JSON.stringify(transcriptSearchUrl)],
        ['"@/lib/classroom-types"', JSON.stringify(classroomTypesUrl)],
      ],
      true,
    ),
  );
  const transcriptListShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function TranscriptList() { return React.createElement("div", null); }
  `);
  const notesHookShimUrl = asModule(`
    import { useCallback } from ${JSON.stringify(reactUrl)};
    export function useNotesAutosave() {
      const loadClassroom = useCallback(() => {}, []);
      const hasPendingWork = useCallback(() => false, []);
      const flush = useCallback(() => globalThis.__recordViewTest.flush(), []);
      return {
        draft: "edited note",
        setDraft: () => {},
        saveState: "error",
        localDraftState: "persisted",
        dirty: true,
        error: "笔记已在其他窗口更新",
        errorInfo: null,
        conflict: true,
        saveNow: () => {},
        discard: () => {},
        loadClassroom,
        hasPendingWork,
        retryPending: async () => true,
        flush,
      };
    }
  `);
  const useClassroomShimUrl = asModule(`
    export const initialSettings = ${JSON.stringify(baseSettings)};
  `);
  const recordClientShimUrl = asModule(`
    export async function readFullClassroom() {
      return {
        classroom: {
          id: "cls-rec-1",
          title: "CS 101",
          notes: "old server notes",
          revision: 1,
          segments_revision: 1,
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
        segments: [
          { id: "s1", offset_ms: 1000, english: "Hello class", chinese: "大家好", translation_group: [] },
        ],
        analyses: [],
        nextCursor: null,
      };
    }
    export function downloadClassroom() {}
    export function downloadGroupedClassroomBackup() {}
    export async function refreshClassroomIfStale(x) { return { ...x, changed: false, segmentsReloaded: false }; }
    export function isAuthRecoveryError() { return false; }
    export function toRecoveryError(e, fb = "error") {
      return { message: e && e.message ? e.message : fb };
    }
  `);

  const inlineTitleRenameShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function InlineTitleRename({ title }) {
      return React.createElement("span", null, title);
    }
  `);
  const transcriptSearchBarShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function TranscriptSearchBar() {
      return React.createElement("div", null);
    }
  `);
  const exportDialogShimUrl = asModule(`
    export function ClassroomExportDialog() { return null; }
  `);
  const copyTranscriptShimUrl = asModule(`
    export function CopyTranscriptButton() { return null; }
  `);

  const exportRecoveryUrl = asModule(
    await compileModule("lib/export-recovery.ts", [
      ['from "./classroom-client"', `from ${JSON.stringify(recordClientShimUrl)}`],
    ]),
  );

  const recordAudioPlayerHookShimUrl = asModule(`
    export function useRecordAudioPlayer() {
      return {
        audioLoaded: false,
        hasAudio: false,
        currentSrc: "",
        playing: false,
        currentAudioMs: 0,
        durationMs: 0,
        playbackRate: 1,
        activeAudioSegmentId: null,
        deleting: false,
        attaching: false,
        warning: null,
        dismissWarning() {},
        togglePlay() {},
        seekToTimelineMs() {},
        seekToAudioMs() {},
        skipSeconds() {},
        cycleSpeed() {},
        downloadAudio() {},
        async deleteAudio() {},
        async attachLocalFile() {},
        audioHandlers: {
          onTimeUpdate() {},
          onLoadedMetadata() {},
          onCanPlay() {},
          onPlay() {},
          onPause() {},
          onEnded() {},
        },
      };
    }
  `);
  const recordAudioPlayerShimUrl = asModule(`
    export function RecordAudioPlayer() { return null; }
    export function MissingAudioPrompt() { return null; }
  `);

  const recordPageUrl = asModule(
    await compileModule(
      "app/records/[id]/page.tsx",
      [
        ['"next/navigation"', JSON.stringify(nextNavShimUrl)],
        ['"@/components/classroom-link"', JSON.stringify(linkShimUrl)],
        ['"@/components/record-audio-player"', JSON.stringify(recordAudioPlayerShimUrl)],
        ['"@/hooks/use-record-audio-player"', JSON.stringify(recordAudioPlayerHookShimUrl)],
        ['"@/components/ui/switch"', JSON.stringify(switchShimUrl)],
        ['"@/components/ui/dialog"', JSON.stringify(dialogShimUrl)],
        ['"@/components/classroom-export-dialog"', JSON.stringify(exportDialogShimUrl)],
        ['"@/components/connection-settings"', JSON.stringify(connectionSettingsShimUrl)],
        ['"@/components/copy-transcript-button"', JSON.stringify(copyTranscriptShimUrl)],
        ['"@/components/inline-title-rename"', JSON.stringify(inlineTitleRenameShimUrl)],
        ['"@/components/mcp-summary-dialog"', JSON.stringify(mcpDialogShimUrl)],
        ['"@/components/notes-editor"', JSON.stringify(notesEditorShimUrl)],
        ['"@/components/recovery-banner"', JSON.stringify(recoveryBannerShimUrl)],
        ['"@/components/records-shell"', JSON.stringify(shellShimUrl)],
        ['"@/components/summary-markdown"', JSON.stringify(summaryMarkdownShimUrl)],
        ['"@/components/summary-card"', JSON.stringify(summaryCardUrl)],
        ['"@/lib/summary-markdown"', JSON.stringify(summaryMarkdownUrl)],
        ['"@/components/summary-panel-actions"', JSON.stringify(summaryPanelActionsUrl)],
        [
          '"@/components/lecture-chat-panel"',
          JSON.stringify(asModule("export function LectureChatPanel() { return null; }")),
        ],
        [
          '"@/components/lecture-chat-container"',
          JSON.stringify(asModule("export function LectureChatContainer() { return null; }")),
        ],
        ['"@/components/transcript-search-bar"', JSON.stringify(transcriptSearchBarShimUrl)],
        ['"@/hooks/use-notes-autosave"', JSON.stringify(notesHookShimUrl)],
        ['"@/hooks/use-classroom-summary"', JSON.stringify(useClassroomSummaryUrl)],
        [
          '"@/hooks/use-classroom-chat"',
          JSON.stringify(
            asModule(
              "export function useClassroomChat() { return { messages: [], loadingHistory: false, sending: false, clearing: false, pendingQuestion: null, streamingContent: '', thinking: false, error: null, missingKeyPrompt: false, hasKey: false, send: async () => false, stop() {}, clear: async () => {}, clearError() {} }; }",
            ),
          ),
        ],
        [
          '"@/hooks/use-segment-editor"',
          JSON.stringify(
            asModule(
              "export function useSegmentEditor() { return { activeEdit: null, retranslatePrompt: null, isSegmentEditable: () => false, startEdit() {}, updateDraft() {}, cancelEdit() {}, commitEdit: async () => true, retryCommit: async () => true, dismissError() {}, triggerRetranslate: async () => {}, dismissRetranslate() {}, hasActiveEdit: () => false }; }",
            ),
          ),
        ],
        [
          '"@/lib/segment-edit"',
          JSON.stringify(
            asModule(
              "export function applyLocalSegmentEdit(rows) { return rows; } export function applyOptimisticSegmentEdit(rows) { return { segments: rows, patch: null }; } export function revertOptimisticSegmentEdit(rows) { return rows; }",
            ),
          ),
        ],
        ['"@/hooks/use-classroom"', JSON.stringify(useClassroomShimUrl)],
        ['"@/lib/connection-preferences"', JSON.stringify(connectionPreferencesUrl)],
        ['"@/components/transcript-list"', JSON.stringify(transcriptListShimUrl)],
        ['"@/lib/classroom-client"', JSON.stringify(recordClientShimUrl)],
        ['"@/lib/classroom-polling"', JSON.stringify(classroomPollingUrl)],
        ['"@/lib/export-recovery"', JSON.stringify(exportRecoveryUrl)],
        ['"@/lib/reauth"', JSON.stringify(reauthUrl)],
        ['"@/lib/semantic-translation"', JSON.stringify(semanticTranslationUrl)],
        ['"@/lib/transcript-search"', JSON.stringify(transcriptSearchUrl)],
        ['"@/lib/classroom-types"', JSON.stringify(classroomTypesUrl)],
      ],
      true,
    ),
  );

  const { default: RecordDetail } = await import(recordPageUrl);
  const container = fakeDoc.createElement("div");
  fakeDoc.body.appendChild(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(React.createElement(RecordDetail));
    });

    // Pre-generation disclosure must be visible before clicking generate
    assert.ok(
      container.textContent.includes(SUMMARY_DATA_DISCLOSURE),
      "archived view should disclose transcript + notes transfer before generation",
    );

    const genBtn = findAll(
      container,
      (n) => n.tagName === "BUTTON" && n.textContent.includes("生成总结"),
    )[0];
    assert.ok(genBtn, "expected generate button in archived view");

    // 1. notes.flush() returns false -> block generation and explain recovery
    await act(async () => {
      genBtn.click();
    });
    assert.equal(flushCalls, 1);
    assert.equal(summaryClientHarness.summarizeCalls.length, 0);
    assert.ok(
      container.textContent.includes("未能同步个人笔记"),
      "archived view should show recovery guidance when notes.flush() returns false",
    );

    // 2. notes.flush() rejects -> block generation and explain recovery
    flushMode = "reject";
    await act(async () => {
      genBtn.click();
    });
    assert.equal(flushCalls, 2);
    assert.equal(summaryClientHarness.summarizeCalls.length, 0);
    assert.ok(
      container.textContent.includes("保存笔记超时"),
      "archived view should surface rejection recovery message",
    );

    // 3. External assistant workflow button works
    const mcpBtn = findAll(
      container,
      (n) => n.tagName === "BUTTON" && n.textContent.includes("连接外部 AI 助手"),
    )[0];
    assert.ok(mcpBtn, "expected external assistant button in archived view");
    await act(async () => {
      mcpBtn.click();
    });
    assert.ok(mcpOpened > 0, "clicking external assistant button should open McpSummaryDialog");

    // 4. Once notes.flush() succeeds -> generation proceeds
    flushMode = "true";
    await act(async () => {
      genBtn.click();
    });
    assert.equal(summaryClientHarness.summarizeCalls.length, 1);
    assert.ok(container.textContent.includes("归档课堂总结"));
  } finally {
    await act(async () => {
      root.unmount();
    });
    delete globalThis.__recordViewTest;
    restore();
  }
});

test("live classroom view blocks summary generation when flushNotes() returns false or rejects, explains recovery, and discloses data usage", async () => {
  const { fakeDoc, findAll, restore } = createFakeDom();
  const { createRoot } = await import("react-dom/client");
  summaryClientHarness.summarizeCalls = [];
  summaryClientHarness.summarizeImpl = async ({ classroomId }) => ({
    id: "ana-live-1",
    classroom_id: classroomId,
    title: "实时课堂总结",
    content: "## 重点\n- 内容 [00:20]",
    created_at: "2026-01-01T00:30:00Z",
  });

  let flushMode = "false";
  let flushCalls = 0;
  let mcpOpened = 0;
  const prepended = [];

  globalThis.__liveViewTest = {
    async flushNotes() {
      flushCalls += 1;
      if (flushMode === "false") return false;
      if (flushMode === "reject") throw new Error("笔记同步被拒绝");
      return true;
    },
    prependAnalysis(a) {
      prepended.push(a);
    },
    onMcpOpen() {
      mcpOpened += 1;
    },
  };

  globalThis.fetch = async (url) => {
    if (String(url).includes("/api/config")) {
      return new Response(JSON.stringify({ gemini: true, deepseek: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("{}", { status: 200 });
  };

  const nextNavShimUrl = asModule(`export function useRouter() { return { push() {} }; }`);
  const tabsShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    const TabsCtx = React.createContext({ value: "summary", onValueChange: () => {} });
    export function Tabs({ value, onValueChange, children }) {
      return React.createElement(TabsCtx.Provider, { value: { value, onValueChange } }, React.createElement("div", { "data-active-tab": value }, children));
    }
    export function TabsList({ children }) { return React.createElement("div", null, children); }
    export function TabsTrigger({ value, children }) {
      const ctx = React.useContext(TabsCtx);
      return React.createElement("button", { type: "button", onClick: () => ctx.onValueChange(value) }, children);
    }
    export function TabsContent({ value, children }) {
      const ctx = React.useContext(TabsCtx);
      return ctx.value === value ? React.createElement("div", null, children) : null;
    }
  `);
  const dialogShimUrl = asModule(`
    export function Dialog({ children }) { return children || null; }
    export function DialogContent({ children }) { return children || null; }
    export function DialogTitle({ children }) { return children || null; }
    export function DialogDescription({ children }) { return children || null; }
  `);
  const switchShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function Switch() { return React.createElement("button", { type: "button" }); }
  `);
  const selectShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function Select({ children }) { return React.createElement("div", null, children); }
    export function SelectTrigger({ children }) { return React.createElement("div", null, children); }
    export function SelectValue() { return null; }
    export function SelectContent({ children }) { return React.createElement("div", null, children); }
    export function SelectGroup({ children }) { return React.createElement("div", null, children); }
    export function SelectLabel({ children }) { return React.createElement("div", null, children); }
    export function SelectItem({ children }) { return React.createElement("div", null, children); }
  `);
  const appShellShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function AppShell({ children }) { return React.createElement("div", null, children); }
  `);
  const linkShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export default function Link({ children, href }) { return React.createElement("a", { href }, children); }
  `);
  const connectionSettingsShimUrl = asModule(`export function ConnectionSettings() { return null; }`);
  const liveStatusShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function LiveStatusRegion({ children }) { return React.createElement("span", null, children); }
  `);
  const liveTelemetryShimUrl = asModule(`
    export function LevelMeter() { return null; }
    export function RecordingTimer() { return null; }
  `);
  const mcpDialogShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function McpSummaryDialog({ open }) {
      if (open) globalThis.__liveViewTest.onMcpOpen();
      return open ? React.createElement("div", { "data-mcp-open": "true" }, "MCP Dialog") : null;
    }
  `);
  const notesEditorShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function NotesEditor() { return React.createElement("div", { className: "notes-editor-live" }, "Notes Editor"); }
  `);
  const recoveryBannerShimUrl = asModule(`export function RecoveryBanner() { return null; }`);
  const summaryMarkdownShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function SummaryMarkdown({ content }) { return React.createElement("div", null, content); }
  `);
  const summaryCardLiveUrl = asModule(
    await compileModule(
      "components/summary-card.tsx",
      [
        ['"@/components/summary-markdown"', JSON.stringify(summaryMarkdownShimUrl)],
        ['"@/lib/transcript-search"', JSON.stringify(transcriptSearchUrl)],
        ['"@/lib/classroom-types"', JSON.stringify(classroomTypesUrl)],
      ],
      true,
    ),
  );
  const transcriptListShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function TranscriptList() { return React.createElement("div", null); }
  `);
  const useWebMcpShimUrl = asModule(`export function useWebMcp() {}`);
  const useClassroomShimUrl = asModule(`
    const stableClassroom = {
      id: "cls-live-1",
      title: "Live Lecture 1",
      notes: "server notes",
      revision: 2,
      segments_revision: 1,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const stableClassrooms = [stableClassroom];
    const stableSegments = [
      { id: "s1", offset_ms: 1000, english: "Welcome to lecture", chinese: "欢迎来到课堂", translation_group: [] },
    ];
    const stableAnalyses = [];
    const stableSettings = ${JSON.stringify(baseSettings)};
    export function useClassroom() {
      return {
        settings: stableSettings,
        setSettings: () => {},
        clearSettings: () => stableSettings,
        classrooms: stableClassrooms,
        current: stableClassroom,
        segments: stableSegments,
        rawSegments: stableSegments,
        analyses: stableAnalyses,
        notes: "local edited notes",
        setNotes: () => {},
        saveNotes: () => {},
        flushNotes: () => globalThis.__liveViewTest.flushNotes(),
        discardNotes: () => {},
        dirty: true,
        notesSaveState: "error",
        notesLocalDraftState: "persisted",
        notesError: "笔记已在其他窗口更新",
        notesErrorInfo: null,
        notesConflict: true,
        hasPendingNotes: () => true,
        error: "",
        errorInfo: null,
        setError: () => {},
        setErrorInfo: () => {},
        busy: false,
        status: "idle",
        activeMode: "live",
        fallbackActive: false,
        interim: "",
        elapsedBase: 0,
        recordingStartedAt: 0,
        demo: false,
        unsaved: 0,
        activeUnsaved: 0,
        backgroundUnsaved: 0,
        blockingUnsaved: 0,
        quarantined: [],
        activeRetryableQuarantined: [],
        backgroundRetryableQuarantined: [],
        orphaned404Quarantined: [],
        retryableQuarantinedCount: 0,
        orphaned404Count: 0,
        syncScope: {
          unsaved: 0,
          activeUnsaved: 0,
          backgroundUnsaved: 0,
          blockingUnsaved: 0,
          syncPaused: false,
          activeSyncPaused: false,
          pausedClassroomCount: 0,
          backgroundPausedCount: 0,
          activeRetryableQuarantined: [],
          backgroundRetryableQuarantined: [],
          orphaned404Quarantined: [],
          retryableQuarantinedCount: 0,
          orphaned404Count: 0,
          totalQuarantinedCount: 0,
          hasRetryableWork: false,
          isOrphaned404Only: false,
          showSyncBar: false,
          pendingSyncLabel: "",
          primaryRetryLabel: "重试同步",
        },
        syncPaused: false,
        activeSyncPaused: false,
        pausedClassroomCount: 0,
        backgroundPausedCount: 0,
        reauthenticating: false,
        translationPending: 0,
        draftPending: 0,
        refining: false,
        streamCharacters: 0,
        thinkingActive: false,
        devices: [],
        capturePaused: false,
        captureAlert: null,
        journalStorageState: "ready",
        subscribeLevel: () => () => {},
        getLevel: () => 0,
        start: async () => {},
        stop: async () => {},
        cancelConnect: async () => {},
        loadClassroom: async () => true,
        newClassroom: async () => {},
        showDemo: async () => true,
        prepareExportData: async () => ({
          classroom: { title: "Physics 201", notes: "" },
          segments: [],
          analyses: [],
        }),
        exportClassroom: () => {},
        exportOrphanedQuarantined: () => false,
        exportBackgroundRetryableQuarantined: () => false,
        retryQuarantinedGroup: async () => true,
        dismissOrphanedQuarantined: async () => {},
        retryTranslation: () => {},
        retrySync: () => {},
        retryQuarantinedSegment: async () => {},
        dismissQuarantinedSegment: async () => {},
        drainPendingSaves: async () => true,
        reauthenticate: async () => {},
        refreshDevices: async () => {},
        resumeCapture: async () => {},
        dismissCaptureAlert: () => {},
        prepareRename: async () => ({ ok: true, revision: 1 }),
        applyRenamedClassroom: () => {},
        prependAnalysis: (a) => globalThis.__liveViewTest.prependAnalysis(a),
      };
    }
  `);

  const inlineTitleRenameShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function InlineTitleRename({ title }) {
      return React.createElement("span", null, title);
    }
  `);
  const importMediaDialogShimUrl = asModule(`
    export function ImportMediaDialog() {
      return null;
    }
  `);
  const transcriptSearchBarShimUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export function TranscriptSearchBar() {
      return React.createElement("div", null);
    }
  `);
  const exportDialogShimUrl = asModule(`
    export function ClassroomExportDialog() { return null; }
  `);
  const copyTranscriptShimUrl = asModule(`
    export function CopyTranscriptButton() { return null; }
  `);
  const quarantineDrawerShimUrl = asModule(`
    export function QuarantineRecoveryDrawer() {
      return null;
    }
  `);

  const livePageUrl = asModule(
    await compileModule(
      "app/page.tsx",
      [
        ['"next/navigation"', JSON.stringify(nextNavShimUrl)],
        ['"@/components/ui/tabs"', JSON.stringify(tabsShimUrl)],
        ['"@/components/ui/dialog"', JSON.stringify(dialogShimUrl)],
        ['"@/components/ui/switch"', JSON.stringify(switchShimUrl)],
        ['"@/components/ui/select"', JSON.stringify(selectShimUrl)],
        ['"@/components/app-shell"', JSON.stringify(appShellShimUrl)],
        ['"@/components/classroom-export-dialog"', JSON.stringify(exportDialogShimUrl)],
        ['"@/components/classroom-link"', JSON.stringify(linkShimUrl)],
        ['"@/components/connection-settings"', JSON.stringify(connectionSettingsShimUrl)],
        ['"@/components/import-media-dialog"', JSON.stringify(importMediaDialogShimUrl)],
        ['"@/components/copy-transcript-button"', JSON.stringify(copyTranscriptShimUrl)],
        ['"@/components/inline-title-rename"', JSON.stringify(inlineTitleRenameShimUrl)],
        ['"@/components/live-status-region"', JSON.stringify(liveStatusShimUrl)],
        ['"@/components/live-telemetry"', JSON.stringify(liveTelemetryShimUrl)],
        ['"@/components/mcp-summary-dialog"', JSON.stringify(mcpDialogShimUrl)],
        ['"@/components/notes-editor"', JSON.stringify(notesEditorShimUrl)],
        ['"@/components/quarantine-recovery-drawer"', JSON.stringify(quarantineDrawerShimUrl)],
        ['"@/components/recovery-banner"', JSON.stringify(recoveryBannerShimUrl)],
        ['"@/components/summary-markdown"', JSON.stringify(summaryMarkdownShimUrl)],
        ['"@/components/summary-card"', JSON.stringify(summaryCardLiveUrl)],
        ['"@/lib/summary-markdown"', JSON.stringify(summaryMarkdownUrl)],
        ['"@/components/summary-panel-actions"', JSON.stringify(summaryPanelActionsUrl)],
        [
          '"@/components/lecture-chat-panel"',
          JSON.stringify(asModule("export function LectureChatPanel() { return null; }")),
        ],
        [
          '"@/components/lecture-chat-container"',
          JSON.stringify(asModule("export function LectureChatContainer() { return null; }")),
        ],
        ['"@/components/transcript-search-bar"', JSON.stringify(transcriptSearchBarShimUrl)],
        ['"@/hooks/use-classroom-summary"', JSON.stringify(useClassroomSummaryUrl)],
        [
          '"@/hooks/use-classroom-chat"',
          JSON.stringify(
            asModule(
              "export function useClassroomChat() { return { messages: [], loadingHistory: false, sending: false, clearing: false, pendingQuestion: null, streamingContent: '', thinking: false, error: null, missingKeyPrompt: false, hasKey: false, send: async () => false, stop() {}, clear: async () => {}, clearError() {} }; }",
            ),
          ),
        ],
        [
          '"@/hooks/use-segment-editor"',
          JSON.stringify(
            asModule(
              "export function useSegmentEditor() { return { activeEdit: null, retranslatePrompt: null, isSegmentEditable: () => false, startEdit() {}, updateDraft() {}, cancelEdit() {}, commitEdit: async () => true, retryCommit: async () => true, dismissError() {}, triggerRetranslate: async () => {}, dismissRetranslate() {}, hasActiveEdit: () => false }; }",
            ),
          ),
        ],
        ['"@/components/transcript-list"', JSON.stringify(transcriptListShimUrl)],
        ['"@/lib/transcript-search"', JSON.stringify(transcriptSearchUrl)],
        ['"@/lib/translation-config"', JSON.stringify(translationConfigUrl)],
        ['"@/lib/connection-preferences"', JSON.stringify(connectionPreferencesUrl)],
        ['"@/lib/transcript-scroll"', JSON.stringify(transcriptScrollUrl)],
        ['"@/lib/transcript-announcement"', JSON.stringify(transcriptAnnouncementUrl)],
        ['"@/lib/navigation-guard"', JSON.stringify(navigationGuardUrl)],
        ['"@/hooks/use-classroom"', JSON.stringify(useClassroomShimUrl)],
        ['"@/hooks/use-webmcp"', JSON.stringify(useWebMcpShimUrl)],
        ['"@/lib/classroom-types"', JSON.stringify(classroomTypesUrl)],
        ['"@/lib/classroom-client"', JSON.stringify(classroomClientUrl)],
      ],
      true,
    ),
  );

  const { default: Home } = await import(livePageUrl);
  const container = fakeDoc.createElement("div");
  fakeDoc.body.appendChild(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(React.createElement(Home));
    });

    // Pre-generation disclosure must be visible before clicking generate
    assert.ok(
      container.textContent.includes(SUMMARY_DATA_DISCLOSURE),
      "live view should disclose transcript + notes transfer before generation",
    );

    const findGenBtn = () =>
      findAll(
        container,
        (n) => n.tagName === "BUTTON" && n.textContent.includes("生成总结"),
      )[0];

    // 1. flushNotes() returns false -> block generation and offer recovery button
    await act(async () => {
      findGenBtn().click();
    });
    assert.equal(flushCalls, 1);
    assert.equal(summaryClientHarness.summarizeCalls.length, 0);
    assert.ok(container.textContent.includes("未能同步个人笔记"));
    const goNotesBtn = findAll(
      container,
      (n) => n.tagName === "BUTTON" && n.textContent.includes("前往我的笔记"),
    )[0];
    assert.ok(goNotesBtn, "live view should provide a recovery button to open notes");

    // Clicking recovery button switches to the notes tab
    await act(async () => {
      goNotesBtn.click();
    });
    assert.ok(
      container.textContent.includes("Notes Editor"),
      "clicking recovery button should reveal the notes editor",
    );

    // Switch back to summary tab
    const summaryTabBtn = findAll(
      container,
      (n) => n.tagName === "BUTTON" && n.textContent.includes("课堂总结"),
    )[0];
    await act(async () => {
      summaryTabBtn.click();
    });

    // 2. flushNotes() rejects -> block generation and show error details
    flushMode = "reject";
    await act(async () => {
      findGenBtn().click();
    });
    assert.equal(flushCalls, 2);
    assert.equal(summaryClientHarness.summarizeCalls.length, 0);
    assert.ok(container.textContent.includes("笔记同步被拒绝"));

    // 3. External assistant workflow button opens McpSummaryDialog
    const mcpBtn = findAll(
      container,
      (n) => n.tagName === "BUTTON" && n.textContent.includes("连接外部 AI 助手"),
    )[0];
    assert.ok(mcpBtn, "expected external assistant button in live view");
    await act(async () => {
      mcpBtn.click();
    });
    assert.ok(mcpOpened > 0, "clicking external assistant button should open McpSummaryDialog");

    // 4. Once flushNotes() returns true -> generation proceeds and saves analysis
    flushMode = "true";
    await act(async () => {
      findGenBtn().click();
    });
    assert.equal(summaryClientHarness.summarizeCalls.length, 1);
    assert.equal(prepended.length, 1);
    assert.equal(prepended[0].title, "实时课堂总结");
  } finally {
    await act(async () => {
      root.unmount();
    });
    delete globalThis.__liveViewTest;
    restore();
  }
});

test("README discloses that built-in AI summary sends transcript and personal notes and preserves external MCP workflow", async () => {
  const readme = await readFile(path.join(root, "README.md"), "utf8");
  assert.match(readme, /使用内置 AI 总结时.*转写内容.*个人笔记.*翻译 \/ LLM 服务商/);
  assert.match(readme, /使用外部 AI 助手（MCP）总结时/);
  assert.match(readme, /summarize_classroom/);
});

test("hero summary button opens built-in summary tab without opening MCP dialog and guards active summary runs", async () => {
  const [homeSrc, recordSrc, settingsSrc] = await Promise.all([
    readFile(path.join(root, "app/page.tsx"), "utf8"),
    readFile(path.join(root, "app/records/[id]/page.tsx"), "utf8"),
    readFile(path.join(root, "components/connection-settings.tsx"), "utf8"),
  ]);

  // Hero summary button calls revealSummaryPanel and never renders old "连接总结助手" label
  assert.doesNotMatch(homeSrc, /连接总结助手/);
  assert.match(
    homeSrc,
    /className="outline-btn summary-shortcut-btn"\s+onClick=\{revealSummaryPanel\}/,
  );

  // Live workspace guards summary.generating in locked, navigationLockedReason, guardClassroomLeave, switchClassroom, enterDemo, and beforeunload
  assert.match(homeSrc, /summaryGenerating:\s*summary\.generating/);
  assert.match(homeSrc, /summary\.generating\s*\|\|\s*blockingUnsaved > 0/);
  assert.match(homeSrc, /async function switchClassroom[\s\S]*?if \(summary\.generating\)/);
  assert.match(homeSrc, /async function enterDemo[\s\S]*?if \(summary\.generating\)/);
  assert.match(homeSrc, /addEventListener\("beforeunload", unload\)/);

  // Record detail page guards beforeunload and beforeNavigate with summary.generating and passes typed providerLockReason
  assert.match(recordSrc, /hasPendingWork\(\) \|\| summary\.generating/);
  assert.match(recordSrc, /function beforeNavigate[\s\S]*?if \(summary\.generating\)/);
  assert.match(recordSrc, /providerLockReason=\{summary\.generating \? "summary" : null\}/);
  assert.doesNotMatch(recordSrc, /translationLocked=/);

  // ConnectionSettings labels shared provider for both translation and summary and supports typed lock reasons
  assert.match(settingsSrc, /<legend>\s*<span>翻译与总结模型服务<\/span>/);
  assert.match(settingsSrc, /翻译与总结 API Key/);
  assert.match(settingsSrc, /翻译与总结模型名称/);
  assert.match(settingsSrc, /effectiveProviderLockReason === "summary"/);
  assert.match(settingsSrc, /正在生成课堂总结；模型服务参数已锁定/);
  assert.match(settingsSrc, /effectiveProviderLockReason === "translation"/);
  assert.match(settingsSrc, /保存并生成总结/);
});

test("useClassroomSummary.start(settingsOverride) starts immediately with newly saved API key", async () => {
  const { fakeDoc, restore } = createFakeDom();
  const { createRoot } = await import("react-dom/client");
  summaryClientHarness.summarizeCalls = [];
  summaryClientHarness.summarizeImpl = async ({ classroomId, settings }) => ({
    id: "ana-after-key",
    classroom_id: classroomId,
    title: `总结(${settings.deepseekKey})`,
    content: "## 要点\n- 完成 [00:05]",
    created_at: "2026-01-01T00:40:00Z",
  });

  const saved = [];
  let latestHook = null;
  const noKeySettings = {
    ...baseSettings,
    deepseekKey: "",
    translationKeys: [],
  };

  function Harness() {
    latestHook = useClassroomSummary({
      classroomId: "cls-key-test",
      canGenerate: true,
      settings: noKeySettings,
      configured: { deepseek: false },
      onBeforeGenerate: async () => true,
      onAnalysisSaved: (a) => saved.push(a),
    });
    return null;
  }

  const container = fakeDoc.createElement("div");
  fakeDoc.body.appendChild(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(React.createElement(Harness));
    });

    // Without key, start() prompts for missing key
    await act(async () => {
      await latestHook.start();
    });
    assert.equal(latestHook.missingKeyPrompt, true);
    assert.equal(summaryClientHarness.summarizeCalls.length, 0);

    // Passing freshly saved settings immediately starts generation without stale closure
    await act(async () => {
      await latestHook.start({ ...noKeySettings, deepseekKey: "sk-fresh" });
    });
    assert.equal(summaryClientHarness.summarizeCalls.length, 1);
    assert.equal(summaryClientHarness.summarizeCalls[0].settings.deepseekKey, "sk-fresh");
    assert.equal(saved.length, 1);
    assert.equal(saved[0].title, "总结(sk-fresh)");
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("SummaryActionControls selects built-in presets and persists custom template create/edit/delete in localStorage", async () => {
  const { fakeDoc, findAll, restore } = createFakeDom();
  const { createRoot } = await import("react-dom/client");

  const backingStore = new Map();
  globalThis.localStorage = {
    getItem: (k) => (backingStore.has(k) ? backingStore.get(k) : null),
    setItem: (k, v) => backingStore.set(k, String(v)),
    removeItem: (k) => backingStore.delete(k),
  };

  const windowListeners = new Map();
  globalThis.window.addEventListener = (type, fn) => {
    if (!windowListeners.has(type)) windowListeners.set(type, new Set());
    windowListeners.get(type).add(fn);
  };
  globalThis.window.removeEventListener = (type, fn) => {
    windowListeners.get(type)?.delete(fn);
  };
  globalThis.window.dispatchEvent = (event) => {
    const set = windowListeners.get(event.type);
    if (set) {
      for (const fn of set) fn(event);
    }
    return true;
  };

  const generatedSelections = [];

  function DualViewHarness() {
    return React.createElement(
      "div",
      null,
      React.createElement(
        "div",
        { "data-view": "live" },
        React.createElement(SummaryActionControls, {
          hasAnalyses: false,
          generating: false,
          disabled: false,
          progress: { characters: 0, thinking: false },
          error: null,
          missingKeyPrompt: false,
          onGenerate: (sel) => generatedSelections.push({ view: "live", sel }),
          onStop: () => {},
          onOpenSettings: () => {},
          onOpenMcp: () => {},
          layout: "sidebar",
        }),
      ),
      React.createElement(
        "div",
        { "data-view": "record" },
        React.createElement(SummaryActionControls, {
          hasAnalyses: true,
          generating: false,
          disabled: false,
          progress: { characters: 0, thinking: false },
          error: null,
          missingKeyPrompt: false,
          onGenerate: (sel) => generatedSelections.push({ view: "record", sel }),
          onStop: () => {},
          onOpenSettings: () => {},
          onOpenMcp: () => {},
          layout: "record",
        }),
      ),
    );
  }

  const container = fakeDoc.createElement("div");
  fakeDoc.body.appendChild(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(React.createElement(DualViewHarness));
    });

    // 1. Default selection sends default-lecture templateId
    const liveView = findAll(container, (n) => n.getAttribute?.("data-view") === "live")[0];
    const recordView = findAll(container, (n) => n.getAttribute?.("data-view") === "record")[0];

    const liveGenBtn = findAll(
      liveView,
      (n) => n.tagName === "BUTTON" && n.textContent.includes("生成总结"),
    )[0];
    await act(async () => {
      liveGenBtn.click();
    });
    assert.deepEqual(generatedSelections[0], {
      view: "live",
      sel: { templateId: "default-lecture" },
    });

    // 2. Selecting a built-in preset updates localStorage and syncs to record view
    const liveSelect = findAll(liveView, (n) => n.tagName === "SELECT")[0];
    assert.ok(liveSelect);
    await act(async () => {
      liveSelect.value = "stem-derivation";
      liveSelect.dispatchEvent({
        type: "change",
        bubbles: true,
        target: liveSelect,
        currentTarget: liveSelect,
      });
    });

    const recordGenBtn = findAll(
      recordView,
      (n) => n.tagName === "BUTTON" && n.textContent.includes("重新生成"),
    )[0];
    await act(async () => {
      recordGenBtn.click();
    });
    assert.deepEqual(generatedSelections[1], {
      view: "record",
      sel: { templateId: "stem-derivation" },
    });
    assert.equal(
      summaryTemplatesMod.readSummaryTemplatePreferences(globalThis.localStorage)
        .selectedTemplateId,
      "stem-derivation",
    );

    // 3. Creating a custom template via storage/hook immediately reflects in both views
    summaryTemplatesMod.saveSummaryTemplatePreferences(globalThis.localStorage, {
      selectedTemplateId: "custom-sem-1",
      customTemplates: [
        {
          id: "custom-sem-1",
          name: "文学研讨模板",
          sections: [
            { title: "论点与文本", instruction: "整理核心论点与原著引证。" },
          ],
        },
      ],
    });
    await act(async () => {
      globalThis.window.dispatchEvent({
        type: "lectureflow:summary-templates-changed",
      });
    });

    assert.ok(liveView.textContent.includes("文学研讨模板"));
    assert.ok(recordView.textContent.includes("文学研讨模板"));

    // Clicking generate now sends customTemplate payload
    await act(async () => {
      liveGenBtn.click();
    });
    assert.deepEqual(generatedSelections[2], {
      view: "live",
      sel: {
        customTemplate: {
          name: "文学研讨模板",
          sections: [
            { title: "论点与文本", instruction: "整理核心论点与原著引证。" },
          ],
        },
      },
    });

    // 4. Open edit dialog for the custom template and confirm deletion
    const editBtn = findAll(
      liveView,
      (n) => n.tagName === "BUTTON" && n.textContent.includes("编辑"),
    )[0];
    assert.ok(editBtn, "edit button should appear for selected custom template");
    await act(async () => {
      editBtn.click();
    });
    const deleteBtn = findAll(
      liveView,
      (n) => n.tagName === "BUTTON" && n.textContent.includes("删除模板"),
    )[0];
    assert.ok(deleteBtn, "delete button should appear inside custom template edit dialog");
    await act(async () => {
      deleteBtn.click();
    });

    // Clicking 删除模板 must open confirmation dialog without deleting yet
    assert.equal(
      summaryTemplatesMod.readSummaryTemplatePreferences(globalThis.localStorage)
        .customTemplates.length,
      1,
      "clicking 删除模板 should require confirmation before deleting",
    );
    const confirmDeleteBtn = findAll(
      liveView,
      (n) => n.getAttribute?.("data-slot") === "alert-dialog-action",
    )[0];
    assert.ok(confirmDeleteBtn, "confirmation dialog should render confirm button");
    await act(async () => {
      confirmDeleteBtn.click();
    });

    const afterDelete = summaryTemplatesMod.readSummaryTemplatePreferences(
      globalThis.localStorage,
    );
    assert.equal(afterDelete.customTemplates.length, 0);
    assert.equal(afterDelete.selectedTemplateId, "default-lecture");
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("useClassroomSummary resets pendingTemplateRef on classroom switch and syncs on template change", async () => {
  const { fakeDoc, restore } = createFakeDom();
  const { createRoot } = await import("react-dom/client");
  summaryClientHarness.summarizeCalls = [];
  summaryClientHarness.summarizeImpl = async ({ classroomId }) => ({
    id: `ana-${classroomId}`,
    classroom_id: classroomId,
    title: "测试总结",
    content: "## 要点\n- 内容 [00:05]",
    created_at: "2026-01-01T00:10:00Z",
  });

  const backingStore = new Map();
  globalThis.localStorage = {
    getItem: (k) => (backingStore.has(k) ? backingStore.get(k) : null),
    setItem: (k, v) => backingStore.set(k, String(v)),
    removeItem: (k) => backingStore.delete(k),
  };

  const windowListeners = new Map();
  globalThis.window.addEventListener = (type, fn) => {
    if (!windowListeners.has(type)) windowListeners.set(type, new Set());
    windowListeners.get(type).add(fn);
  };
  globalThis.window.removeEventListener = (type, fn) => {
    windowListeners.get(type)?.delete(fn);
  };
  globalThis.window.dispatchEvent = (event) => {
    const set = windowListeners.get(event.type);
    if (set) {
      for (const fn of set) fn(event);
    }
    return true;
  };

  const noKeySettings = { ...baseSettings, deepseekKey: "", translationKeys: [] };
  const withKeySettings = { ...baseSettings, deepseekKey: "sk-added-key", translationKeys: [] };

  let latestHook = null;
  function Harness({ classroomId }) {
    latestHook = useClassroomSummary({
      classroomId,
      canGenerate: true,
      settings: noKeySettings,
      configured: { deepseek: false },
      onAnalysisSaved: () => {},
    });
    return null;
  }

  const container = fakeDoc.createElement("div");
  fakeDoc.body.appendChild(container);
  const root = createRoot(container);

  try {
    // 1. Trigger missing-key prompt in classroom A with template X
    await act(async () => {
      root.render(React.createElement(Harness, { classroomId: "cls-a" }));
    });
    await act(async () => {
      await latestHook.start(undefined, { templateId: "stem-derivation" });
    });
    assert.equal(latestHook.missingKeyPrompt, true);
    assert.equal(summaryClientHarness.summarizeCalls.length, 0);

    // Switch to classroom B: pendingTemplateRef must be cleared and NOT leak template X
    await act(async () => {
      root.render(React.createElement(Harness, { classroomId: "cls-b" }));
    });
    assert.equal(latestHook.missingKeyPrompt, false);
    await act(async () => {
      await latestHook.start(withKeySettings);
    });
    assert.equal(summaryClientHarness.summarizeCalls.length, 1);
    assert.equal(summaryClientHarness.summarizeCalls[0].classroomId, "cls-b");
    assert.equal(summaryClientHarness.summarizeCalls[0].templateId, undefined);
    assert.equal(summaryClientHarness.summarizeCalls[0].customTemplate, undefined);

    // 2. Trigger missing-key prompt in classroom B with template X, then change dropdown to template Y
    await act(async () => {
      await latestHook.start(undefined, { templateId: "stem-derivation" });
    });
    assert.equal(latestHook.missingKeyPrompt, true);

    summaryTemplatesMod.saveSummaryTemplatePreferences(globalThis.localStorage, {
      selectedTemplateId: "office-hours",
      customTemplates: [],
    });
    await act(async () => {
      globalThis.window.dispatchEvent({
        type: summaryTemplatesMod.SUMMARY_TEMPLATES_CHANGED_EVENT,
      });
    });

    // Saving settings resumes with the newly selected template Y, NOT stale template X
    await act(async () => {
      await latestHook.start(withKeySettings);
    });
    assert.equal(summaryClientHarness.summarizeCalls.length, 2);
    assert.equal(summaryClientHarness.summarizeCalls[1].templateId, "office-hours");
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("SummaryActionControls editor form saves custom templates, surfaces localStorage quota errors, and blocks stale cross-tab edits", async () => {
  const { fakeDoc, findAll, restore } = createFakeDom();
  const { createRoot } = await import("react-dom/client");

  const backingStore = new Map();
  let failWritesWith = null;
  globalThis.localStorage = {
    getItem: (k) => (backingStore.has(k) ? backingStore.get(k) : null),
    setItem: (k, v) => {
      if (failWritesWith) throw failWritesWith;
      backingStore.set(k, String(v));
    },
    removeItem: (k) => backingStore.delete(k),
  };

  let changedEventCount = 0;
  const windowListeners = new Map();
  globalThis.window.addEventListener = (type, fn) => {
    if (!windowListeners.has(type)) windowListeners.set(type, new Set());
    windowListeners.get(type).add(fn);
  };
  globalThis.window.removeEventListener = (type, fn) => {
    windowListeners.get(type)?.delete(fn);
  };
  globalThis.window.dispatchEvent = (event) => {
    if (event.type === summaryTemplatesMod.SUMMARY_TEMPLATES_CHANGED_EVENT) {
      changedEventCount += 1;
    }
    const set = windowListeners.get(event.type);
    if (set) {
      for (const fn of set) fn(event);
    }
    return true;
  };

  function setInputValue(el, value) {
    el.value = value;
    const propsKey = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
    if (propsKey && typeof el[propsKey]?.onChange === "function") {
      el[propsKey].onChange({ target: el, currentTarget: el });
      return;
    }
    el.dispatchEvent({
      type: "input",
      bubbles: true,
      target: el,
      currentTarget: el,
    });
  }

  function Harness() {
    return React.createElement(SummaryActionControls, {
      hasAnalyses: false,
      generating: false,
      disabled: false,
      progress: { characters: 0, thinking: false },
      error: null,
      missingKeyPrompt: false,
      onGenerate: () => {},
      onStop: () => {},
      onOpenSettings: () => {},
      onOpenMcp: () => {},
      layout: "sidebar",
    });
  }

  const container = fakeDoc.createElement("div");
  fakeDoc.body.appendChild(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(React.createElement(Harness));
    });

    // 1. Real form-driven custom template creation
    const createBtn = findAll(
      container,
      (n) => n.tagName === "BUTTON" && n.textContent.includes("自定义"),
    )[0];
    assert.ok(createBtn, "expected create custom template button");
    await act(async () => {
      createBtn.click();
    });

    const nameInput = findAll(
      container,
      (n) => n.tagName === "INPUT" && (n.getAttribute("id") || "").endsWith("-name"),
    )[0];
    const sec1Title = findAll(
      container,
      (n) => n.tagName === "INPUT" && n.getAttribute("aria-label") === "第 1 节标题",
    )[0];
    const sec1Instr = findAll(
      container,
      (n) => n.tagName === "TEXTAREA" && n.getAttribute("aria-label") === "第 1 节说明",
    )[0];
    const guidanceInput = findAll(
      container,
      (n) =>
        n.tagName === "TEXTAREA" &&
        (n.getAttribute("id") || "").endsWith("-guidance"),
    )[0];
    assert.ok(nameInput && sec1Title && sec1Instr && guidanceInput);

    await act(async () => {
      setInputValue(nameInput, "表单创建的研讨模板");
      setInputValue(sec1Title, "核心命题与反驳");
      setInputValue(sec1Instr, "梳理课堂正反论点。");
      setInputValue(guidanceInput, "保留关键英文术语。");
    });

    const saveBtn = findAll(
      container,
      (n) => n.tagName === "BUTTON" && n.textContent.includes("保存模板"),
    )[0];
    await act(async () => {
      saveBtn.click();
    });

    // Dialog should close and template should be persisted in localStorage
    assert.equal(
      findAll(container, (n) => n.textContent.includes("新建自定义总结模板")).length,
      0,
      "editor dialog should close after successful save",
    );
    const savedPrefs = summaryTemplatesMod.readSummaryTemplatePreferences(
      globalThis.localStorage,
    );
    assert.equal(savedPrefs.customTemplates.length, 1);
    assert.equal(savedPrefs.customTemplates[0].name, "表单创建的研讨模板");
    assert.equal(savedPrefs.customTemplates[0].sections[0].title, "核心命题与反驳");
    assert.equal(savedPrefs.customTemplates[0].guidance, "保留关键英文术语。");

    // 2. Simulate localStorage QuotaExceededError on save: must NOT close dialog or dispatch event
    const quotaErr = new Error("Quota exceeded");
    quotaErr.name = "QuotaExceededError";
    failWritesWith = quotaErr;
    const eventsBeforeFail = changedEventCount;

    await act(async () => {
      createBtn.click();
    });
    const nameInput2 = findAll(
      container,
      (n) => n.tagName === "INPUT" && (n.getAttribute("id") || "").endsWith("-name"),
    )[0];
    await act(async () => {
      setInputValue(nameInput2, "配额失败模板");
    });
    const saveBtn2 = findAll(
      container,
      (n) => n.tagName === "BUTTON" && n.textContent.includes("保存模板"),
    )[0];
    await act(async () => {
      saveBtn2.click();
    });

    assert.equal(
      changedEventCount,
      eventsBeforeFail,
      "failed localStorage write must not dispatch changed event",
    );
    const saveAlerts = findAll(
      container,
      (n) => n.getAttribute?.("role") === "alert",
    );
    assert.ok(
      saveAlerts.some((n) => n.textContent.includes("存储空间已满")),
      "quota failure must display explicit error alert inside open dialog",
    );
    assert.ok(
      container.textContent.includes("新建自定义总结模板"),
      "dialog must remain open on quota failure",
    );

    // Close create dialog and test delete failure under QuotaExceededError
    const cancelBtn = findAll(
      container,
      (n) => n.tagName === "BUTTON" && n.textContent.trim() === "取消",
    )[0];
    await act(async () => {
      cancelBtn.click();
    });

    const editBtn = findAll(
      container,
      (n) => n.tagName === "BUTTON" && n.textContent.includes("编辑"),
    )[0];
    await act(async () => {
      editBtn.click();
    });
    const deleteBtn = findAll(
      container,
      (n) => n.tagName === "BUTTON" && n.textContent.includes("删除模板"),
    )[0];
    await act(async () => {
      deleteBtn.click();
    });
    const confirmDeleteBtn = findAll(
      container,
      (n) => n.getAttribute?.("data-slot") === "alert-dialog-action",
    )[0];
    assert.ok(confirmDeleteBtn, "expected confirmation action button before delete");
    await act(async () => {
      confirmDeleteBtn.click();
    });

    assert.equal(
      findAll(container, (n) => n.getAttribute?.("role") === "alertdialog").length,
      0,
      "confirmation dialog must close after failed delete attempt",
    );
    assert.equal(
      changedEventCount,
      eventsBeforeFail,
      "failed delete write must not dispatch changed event",
    );
    assert.ok(
      container.textContent.includes("编辑自定义总结模板"),
      "edit dialog must remain open when delete write fails",
    );
    assert.ok(
      container.textContent.includes("存储空间已满"),
      "delete failure must show error alert in dialog",
    );
    assert.equal(
      summaryTemplatesMod.readSummaryTemplatePreferences(globalThis.localStorage)
        .customTemplates.length,
      1,
    );

    // 3. Cross-tab deletion while edit dialog is open must not silently create a duplicate template
    failWritesWith = null;
    summaryTemplatesMod.saveSummaryTemplatePreferences(globalThis.localStorage, {
      selectedTemplateId: "default-lecture",
      customTemplates: [],
    });

    const saveAfterExternalDelete = findAll(
      container,
      (n) => n.tagName === "BUTTON" && n.textContent.includes("保存模板"),
    )[0];
    await act(async () => {
      saveAfterExternalDelete.click();
    });

    assert.ok(
      container.textContent.includes("已在其他标签页中被删除"),
      "editing a template deleted in another tab must show explicit error",
    );
    assert.equal(
      summaryTemplatesMod.readSummaryTemplatePreferences(globalThis.localStorage)
        .customTemplates.length,
      0,
      "must not silently recreate a duplicate template after cross-tab deletion",
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("SummaryActionControls requires AlertDialog confirmation before deleting custom templates, preserves draft on cancel or Escape, and resets confirmation state when editor closes", async () => {
  const { fakeDoc, findAll, restore } = createFakeDom();
  const { createRoot } = await import("react-dom/client");

  const backingStore = new Map();
  let failWritesWith = null;
  globalThis.localStorage = {
    getItem: (k) => (backingStore.has(k) ? backingStore.get(k) : null),
    setItem: (k, v) => {
      if (failWritesWith) throw failWritesWith;
      backingStore.set(k, String(v));
    },
    removeItem: (k) => backingStore.delete(k),
  };

  const windowListeners = new Map();
  globalThis.window.addEventListener = (type, fn) => {
    if (!windowListeners.has(type)) windowListeners.set(type, new Set());
    windowListeners.get(type).add(fn);
  };
  globalThis.window.removeEventListener = (type, fn) => {
    windowListeners.get(type)?.delete(fn);
  };
  globalThis.window.dispatchEvent = (event) => {
    const set = windowListeners.get(event.type);
    if (set) {
      for (const fn of set) fn(event);
    }
    return true;
  };

  summaryTemplatesMod.saveSummaryTemplatePreferences(globalThis.localStorage, {
    selectedTemplateId: "custom-lit-1",
    customTemplates: [
      {
        id: "custom-lit-1",
        name: "文学研讨课 · 论文精读",
        sections: [
          { title: "核心论点与文献脉络", instruction: "提炼研究问题与理论前提。" },
          { title: "关键文本细读", instruction: "拆解原文段落与修辞特征。" },
          { title: "延伸讨论", instruction: "记录研讨反驳与待查文献。" },
        ],
        guidance: "保留英文术语对照。",
      },
    ],
  });

  function setInputValue(el, value) {
    el.value = value;
    const propsKey = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
    if (propsKey && typeof el[propsKey]?.onChange === "function") {
      el[propsKey].onChange({ target: el, currentTarget: el });
      return;
    }
    el.dispatchEvent({
      type: "input",
      bubbles: true,
      target: el,
      currentTarget: el,
    });
  }

  function Harness() {
    return React.createElement(SummaryActionControls, {
      hasAnalyses: false,
      generating: false,
      disabled: false,
      progress: { characters: 0, thinking: false },
      error: null,
      missingKeyPrompt: false,
      onGenerate: () => {},
      onStop: () => {},
      onOpenSettings: () => {},
      onOpenMcp: () => {},
      layout: "sidebar",
    });
  }

  const container = fakeDoc.createElement("div");
  fakeDoc.body.appendChild(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(React.createElement(Harness));
    });

    // Open edit dialog for the custom template
    const editBtn = findAll(
      container,
      (n) => n.tagName === "BUTTON" && n.textContent.includes("编辑"),
    )[0];
    assert.ok(editBtn);
    await act(async () => {
      editBtn.click();
    });

    // Make unsaved edits to the draft
    const nameInput = findAll(
      container,
      (n) => n.tagName === "INPUT" && (n.getAttribute("id") || "").endsWith("-name"),
    )[0];
    const sec1Title = findAll(
      container,
      (n) => n.tagName === "INPUT" && n.getAttribute("aria-label") === "第 1 节标题",
    )[0];
    const guidanceInput = findAll(
      container,
      (n) =>
        n.tagName === "TEXTAREA" &&
        (n.getAttribute("id") || "").endsWith("-guidance"),
    )[0];
    await act(async () => {
      setInputValue(nameInput, "未保存的新标题草稿");
      setInputValue(sec1Title, "未保存的章节草稿");
      setInputValue(guidanceInput, "未保存的格式要求草稿");
    });

    // 1. Clicking 删除模板 opens AlertDialog with template name, section count, and destructive confirm button
    const deleteBtn = findAll(
      container,
      (n) => n.tagName === "BUTTON" && n.textContent.includes("删除模板"),
    )[0];
    await act(async () => {
      deleteBtn.click();
    });

    const alertDialog = findAll(
      container,
      (n) => n.getAttribute?.("role") === "alertdialog",
    )[0];
    assert.ok(alertDialog, "clicking 删除模板 must open AlertDialog");
    assert.ok(
      alertDialog.textContent.includes("确认删除自定义模板「文学研讨课 · 论文精读」？"),
      "AlertDialog title must display active template name",
    );
    assert.ok(
      alertDialog.textContent.includes("3 个自定义章节与格式要求"),
      "AlertDialog description must display section count",
    );
    assert.ok(
      alertDialog.textContent.includes("通用课堂（默认）"),
      "AlertDialog description must state fallback to default template",
    );
    assert.ok(
      alertDialog.textContent.includes("已生成的课堂总结不受影响"),
      "AlertDialog description must clarify saved lecture summaries are unaffected",
    );
    const confirmAction = findAll(
      alertDialog,
      (n) => n.getAttribute?.("data-slot") === "alert-dialog-action",
    )[0];
    assert.ok(confirmAction);
    assert.equal(confirmAction.textContent.trim(), "确认删除");
    assert.ok(
      confirmAction.className.includes("btn-destructive"),
      "confirm button must use destructive variant",
    );
    assert.equal(
      summaryTemplatesMod.readSummaryTemplatePreferences(globalThis.localStorage)
        .customTemplates.length,
      1,
      "template must NOT be deleted before confirmation",
    );

    // 2. Clicking 取消 closes only AlertDialog and preserves unsaved draft edits
    const cancelAction = findAll(
      alertDialog,
      (n) => n.getAttribute?.("data-slot") === "alert-dialog-cancel",
    )[0];
    assert.ok(cancelAction);
    assert.equal(cancelAction.textContent.trim(), "取消");
    await act(async () => {
      cancelAction.click();
    });

    assert.equal(
      findAll(container, (n) => n.getAttribute?.("role") === "alertdialog").length,
      0,
      "AlertDialog must close on cancel",
    );
    assert.ok(
      container.textContent.includes("编辑自定义总结模板"),
      "editor dialog must remain open on cancel",
    );
    assert.equal(
      findAll(
        container,
        (n) => n.tagName === "INPUT" && (n.getAttribute("id") || "").endsWith("-name"),
      )[0].value,
      "未保存的新标题草稿",
      "unsaved name draft must be preserved after cancel",
    );
    assert.equal(
      findAll(
        container,
        (n) => n.tagName === "INPUT" && n.getAttribute("aria-label") === "第 1 节标题",
      )[0].value,
      "未保存的章节草稿",
      "unsaved section title draft must be preserved after cancel",
    );
    assert.equal(
      findAll(
        container,
        (n) =>
          n.tagName === "TEXTAREA" &&
          (n.getAttribute("id") || "").endsWith("-guidance"),
      )[0].value,
      "未保存的格式要求草稿",
      "unsaved guidance draft must be preserved after cancel",
    );

    // 3. Re-open AlertDialog and press Escape: closes only AlertDialog and preserves unsaved draft
    await act(async () => {
      deleteBtn.click();
    });
    const alertDialog2 = findAll(
      container,
      (n) => n.getAttribute?.("role") === "alertdialog",
    )[0];
    assert.ok(alertDialog2);
    const propsKey = Object.keys(alertDialog2).find((k) =>
      k.startsWith("__reactProps$"),
    );
    assert.ok(propsKey && typeof alertDialog2[propsKey]?.onKeyDown === "function");
    await act(async () => {
      alertDialog2[propsKey].onKeyDown({ key: "Escape" });
    });

    assert.equal(
      findAll(container, (n) => n.getAttribute?.("role") === "alertdialog").length,
      0,
      "AlertDialog must close on Escape",
    );
    assert.ok(
      container.textContent.includes("编辑自定义总结模板"),
      "editor dialog must remain open on Escape",
    );
    assert.equal(
      findAll(
        container,
        (n) => n.tagName === "INPUT" && (n.getAttribute("id") || "").endsWith("-name"),
      )[0].value,
      "未保存的新标题草稿",
      "unsaved draft must be preserved after Escape",
    );

    // 4. Closing parent editor dialog resets AlertDialog open state on re-open
    await act(async () => {
      deleteBtn.click();
    });
    assert.equal(
      findAll(container, (n) => n.getAttribute?.("role") === "alertdialog").length,
      1,
    );
    const editorCancelBtn = findAll(
      container,
      (n) =>
        n.tagName === "BUTTON" &&
        n.textContent.trim() === "取消" &&
        n.getAttribute?.("data-slot") !== "alert-dialog-cancel",
    )[0];
    assert.ok(editorCancelBtn);
    await act(async () => {
      editorCancelBtn.click();
    });
    assert.equal(
      findAll(container, (n) => n.getAttribute?.("data-dialog") === "true").length,
      0,
    );
    await act(async () => {
      editBtn.click();
    });
    assert.equal(
      findAll(container, (n) => n.getAttribute?.("role") === "alertdialog").length,
      0,
      "re-opening editor must start with confirmation dialog closed",
    );

    // 5. Re-open AlertDialog and fail storage write on confirm: closes AlertDialog, keeps editor open with inline error
    const storageErr = new Error("SecurityError");
    storageErr.name = "SecurityError";
    failWritesWith = storageErr;
    const deleteBtnAfterReopen = findAll(
      container,
      (n) => n.tagName === "BUTTON" && n.textContent.includes("删除模板"),
    )[0];
    await act(async () => {
      deleteBtnAfterReopen.click();
    });
    const confirmOnError = findAll(
      container,
      (n) => n.getAttribute?.("data-slot") === "alert-dialog-action",
    )[0];
    await act(async () => {
      confirmOnError.click();
    });

    assert.equal(
      findAll(container, (n) => n.getAttribute?.("role") === "alertdialog").length,
      0,
      "AlertDialog must close after storage write error",
    );
    assert.ok(
      container.textContent.includes("编辑自定义总结模板"),
      "editor dialog must stay open on storage write error",
    );
    assert.ok(
      findAll(container, (n) => n.getAttribute?.("role") === "alert").some((n) =>
        n.textContent.includes("无法写入浏览器本地存储"),
      ),
      "inline error alert must explain storage write failure",
    );
    assert.equal(
      summaryTemplatesMod.readSummaryTemplatePreferences(globalThis.localStorage)
        .customTemplates.length,
      1,
      "template must remain intact on storage error",
    );

    // 6. Re-open AlertDialog and confirm deletion with working storage: closes both dialogs and resets to default template
    failWritesWith = null;
    await act(async () => {
      deleteBtnAfterReopen.click();
    });
    const confirmSuccess = findAll(
      container,
      (n) => n.getAttribute?.("data-slot") === "alert-dialog-action",
    )[0];
    await act(async () => {
      confirmSuccess.click();
    });

    assert.equal(
      findAll(container, (n) => n.getAttribute?.("role") === "alertdialog").length,
      0,
      "AlertDialog must close after successful deletion",
    );
    assert.equal(
      findAll(container, (n) => n.getAttribute?.("data-dialog") === "true").length,
      0,
      "editor dialog must close after successful deletion",
    );
    const prefsAfter = summaryTemplatesMod.readSummaryTemplatePreferences(
      globalThis.localStorage,
    );
    assert.equal(prefsAfter.customTemplates.length, 0);
    assert.equal(
      prefsAfter.selectedTemplateId,
      summaryTemplatesMod.DEFAULT_SUMMARY_TEMPLATE_ID,
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});
