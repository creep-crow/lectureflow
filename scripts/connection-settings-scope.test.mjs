import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const reactUrl = import.meta.resolve("react");
const lucideUrl = import.meta.resolve("lucide-react");
const zodUrl = import.meta.resolve("zod");

function asModule(code) {
  return "data:text/javascript;base64," + Buffer.from(code).toString("base64");
}

async function compileModule(relativePath, replacements = [], isTsx = false) {
  let source = await readFile(path.join(root, relativePath), "utf8");
  source = source.replace(/^"use client";\s*/m, "");
  source = source.replaceAll('"react"', JSON.stringify(reactUrl));
  if (isTsx) {
    source = source.replaceAll('"lucide-react"', JSON.stringify(lucideUrl));
  }
  for (const [pattern, replacement] of replacements) {
    source = source.replaceAll(pattern, replacement);
  }
  const output = ts
    .transpileModule(source, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ES2022,
        ...(isTsx ? { jsx: ts.JsxEmit.React } : {}),
      },
    })
    .outputText.replace('from "zod"', `from ${JSON.stringify(zodUrl)}`);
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
      event.target = event.target ?? this;
      const ownListeners = this._listeners.get(event.type);
      if (ownListeners) {
        event.currentTarget = this;
        for (const fn of ownListeners) fn(event);
      }
      let node = this.parentNode;
      while (node) {
        const listeners = node._listeners.get(event.type);
        if (listeners) {
          event.currentTarget = node;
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
      this.checked = false;
      this.files = [];
      this.selected = false;
    }
    get options() {
      return this.childNodes.filter((c) => c.tagName === "OPTION");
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
    focus() {
      if (this.ownerDocument) {
        this.ownerDocument.activeElement = this;
      }
    }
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

  return { fakeDoc, findAll, restore };
}

function getReactProps(node) {
  const key = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
  return key ? node[key] : null;
}

async function loadConnectionSettings() {
  const uiStubUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    const pass = (tag) => ({ children, asChild, ...props }) =>
      asChild ? children : React.createElement(tag, props, children);
    export const DialogTitle = pass("h2");
    export const DialogDescription = pass("p");
    export const Collapsible = ({ children, open: _open, onOpenChange: _onOpenChange, ...props }) => React.createElement("div", props, children);
    export const CollapsibleTrigger = ({ children, asChild }) => asChild ? children : React.createElement("div", null, children);
    export const CollapsibleContent = ({ children, ...props }) => React.createElement("div", props, children);
    export const AlertDialog = ({ children }) => React.createElement("div", null, children);
    export const AlertDialogTrigger = ({ children, asChild }) => asChild ? children : React.createElement("div", null, children);
    export const AlertDialogContent = ({ children }) => React.createElement("div", null, children);
    export const AlertDialogHeader = pass("div");
    export const AlertDialogTitle = pass("h3");
    export const AlertDialogDescription = pass("p");
    export const AlertDialogFooter = pass("div");
    export const AlertDialogCancel = pass("button");
    export const AlertDialogAction = pass("button");
    export const Button = pass("button");
    export const buttonVariants = () => "btn";
    export const Field = pass("div");
    export const FieldLabel = pass("label");
    export const FieldDescription = pass("p");
    export const FieldError = ({ children, ...props }) => children ? React.createElement("p", props, children) : null;
  `);

  const translationConfigUrl = asModule(
    await compileModule("lib/translation-config.ts"),
  );
  const connectionPrefsUrl = asModule(
    await compileModule("lib/connection-preferences.ts", [
      ['"./translation-config"', JSON.stringify(translationConfigUrl)],
    ]),
  );
  const retryAfterUrl = asModule(await compileModule("lib/retry-after.ts"));
  const keyPoolUrl = asModule(
    await compileModule("lib/translation-key-pool.ts", [
      ['"./retry-after"', JSON.stringify(retryAfterUrl)],
    ]),
  );
  const clientStubUrl = asModule(
    `export async function api() { return { models: [] }; }`,
  );

  const settingsUrl = asModule(
    await compileModule(
      "components/connection-settings.tsx",
      [
        ['"@/components/ui/dialog"', JSON.stringify(uiStubUrl)],
        ['"@/components/ui/collapsible"', JSON.stringify(uiStubUrl)],
        ['"@/components/ui/alert-dialog"', JSON.stringify(uiStubUrl)],
        ['"@/components/ui/button"', JSON.stringify(uiStubUrl)],
        ['"@/components/ui/field"', JSON.stringify(uiStubUrl)],
        ['"@/lib/connection-preferences"', JSON.stringify(connectionPrefsUrl)],
        ['"@/lib/translation-key-pool"', JSON.stringify(keyPoolUrl)],
        ['"@/lib/classroom-client"', JSON.stringify(clientStubUrl)],
        ['"@/lib/translation-config"', JSON.stringify(translationConfigUrl)],
      ],
      true,
    ),
  );
  return import(settingsUrl);
}

async function loadRecordsShell() {
  const nextNavStubUrl = asModule(`export function usePathname() { return "/records"; }`);
  const navGuardUrl = asModule(await compileModule("lib/navigation-guard.ts"));
  const linkUrl = asModule(
    await compileModule(
      "components/classroom-link.tsx",
      [
        ['"next/link"', JSON.stringify(asModule(`
          import React from ${JSON.stringify(reactUrl)};
          export default function Link({ href, children, ...props }) {
            return React.createElement("a", { href, ...props }, children);
          }
        `))],
        ['"@/lib/navigation-guard"', JSON.stringify(navGuardUrl)],
      ],
      true,
    ),
  );
  const appShellUrl = asModule(
    await compileModule(
      "components/app-shell.tsx",
      [
        ['"next/navigation"', JSON.stringify(nextNavStubUrl)],
        ['"@/components/classroom-link"', JSON.stringify(linkUrl)],
        ['"@/lib/navigation-guard"', JSON.stringify(navGuardUrl)],
      ],
      true,
    ),
  );
  const recordsShellUrl = asModule(
    await compileModule(
      "components/records-shell.tsx",
      [
        ['"next/navigation"', JSON.stringify(nextNavStubUrl)],
        ['"@/components/classroom-link"', JSON.stringify(linkUrl)],
        ['"@/components/app-shell"', JSON.stringify(appShellUrl)],
        ['"@/lib/navigation-guard"', JSON.stringify(navGuardUrl)],
      ],
      true,
    ),
  );
  return import(recordsShellUrl);
}

async function loadImportMediaDialog() {
  const dialogStubUrl = asModule(`
    import React from ${JSON.stringify(reactUrl)};
    export const Dialog = ({ open, children }) => open ? React.createElement("div", { "data-dialog": "open" }, children) : null;
    export const DialogContent = ({
      children,
      showCloseButton: _showCloseButton,
      onEscapeKeyDown: _onEscapeKeyDown,
      onPointerDownOutside: _onPointerDownOutside,
      ...props
    }) => React.createElement("div", props, children);
    export const DialogTitle = ({ children, ...props }) => React.createElement("h2", props, children);
    export const DialogDescription = ({ children, ...props }) => React.createElement("p", props, children);
  `);
  const classroomTypesUrl = asModule(
    await compileModule("lib/classroom-types.ts"),
  );
  const mediaImportUrl = asModule(`
    export const IMPORT_CHUNK_SECONDS = 25;
    export const MAX_IMPORT_DURATION_SECONDS = 10800;
    export const MAX_IMPORT_FILE_BYTES = 2 * 1024 * 1024 * 1024;
    export const MEDIA_FILE_ACCEPT = ".mp3,.wav,.m4a,.mp4";
    export function deriveClassroomTitle(name) {
      return name.replace(/\\.[^.]+$/, "");
    }
    export function formatFileSize(bytes) {
      return bytes + " B";
    }
    export function formatMediaDuration(sec) {
      return String(sec);
    }
    export function isAbortError(err) {
      return Boolean(err && err.name === "AbortError");
    }
    export function validateMediaFile(file) {
      if (!file || !file.name) return { ok: false, error: "invalid" };
      return { ok: true, kind: "audio", extension: ".mp3" };
    }
  `);
  const clientStubUrl = asModule(`
    export function toRecoveryError(err, fallback) {
      return { message: err instanceof Error ? err.message : fallback };
    }
  `);

  const importDialogUrl = asModule(
    await compileModule(
      "components/import-media-dialog.tsx",
      [
        ['"@/components/ui/dialog"', JSON.stringify(dialogStubUrl)],
        ['"@/lib/classroom-types"', JSON.stringify(classroomTypesUrl)],
        ['"@/lib/classroom-client"', JSON.stringify(clientStubUrl)],
        ['"@/lib/media-import"', JSON.stringify(mediaImportUrl)],
      ],
      true,
    ),
  );
  return import(importDialogUrl);
}

const baseSettings = {
  geminiKey: "gm-saved-live-key",
  deepseekKey: "sk-saved-deepseek",
  translationKeys: ["sk-backup"],
  translationConcurrency: 2,
  translationStream: false,
  translationThinking: false,
  translationThinkingControl: false,
  translationUrl: "https://api.deepseek.com",
  translationProtocol: "deepseek",
  liveModel: "gemini-3.5-transcribe-live",
  translationModel: "deepseek-chat",
  deviceId: "usb-mic-42",
  mode: "chunks",
  chunkModel: "gemini-3.5-transcribe-custom",
};

test("ConnectionSettings scope='summary' hides Gemini key, microphone, and live transcription controls while preserving hidden values on submit", async () => {
  const { ConnectionSettings } = await loadConnectionSettings();

  const html = renderToStaticMarkup(
    React.createElement(ConnectionSettings, {
      scope: "summary",
      settings: baseSettings,
      configured: { gemini: false, deepseek: false },
      missingKeys: null,
      devices: [{ deviceId: "usb-mic-42", label: "USB Mic" }],
      locked: false,
      onApply: () => {},
      onClear: () => baseSettings,
    }),
  );

  assert.match(html, /连接设置/);
  assert.match(html, /配置当前浏览器用于课堂总结与片段重译的模型服务参数及术语提示/);
  assert.match(html, /翻译与总结模型服务/);
  assert.match(html, /自定义词汇与术语提示/);
  assert.match(html, /自定义接口、流式、思考与并发/);
  assert.match(html, /清除已保存的设置与密钥/);
  assert.doesNotMatch(html, /Google AI Studio API Key/);
  assert.doesNotMatch(html, /麦克风设备/);
  assert.doesNotMatch(html, /在浏览器本地保留录音与导入音频/);
  assert.doesNotMatch(html, /转写方式/);
  assert.doesNotMatch(html, /Gemini 转写模型/);
  assert.doesNotMatch(html, /转写模式、/);

  // Interactive submit verifies hidden live fields and geminiKey are preserved verbatim
  const { fakeDoc, findAll, restore } = createFakeDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const container = fakeDoc.createElement("div");
    fakeDoc.body.appendChild(container);
    const rootNode = createRoot(container);

    let applied = null;
    await act(async () => {
      rootNode.render(
        React.createElement(ConnectionSettings, {
          scope: "summary",
          settings: baseSettings,
          configured: { gemini: false, deepseek: false },
          missingKeys: null,
          devices: [],
          locked: false,
          onApply: (next) => {
            applied = next;
          },
          onClear: () => baseSettings,
        }),
      );
    });

    const keyTextarea = findAll(
      container,
      (n) => n.tagName === "TEXTAREA",
    )[0];
    assert.ok(keyTextarea, "Translation API key textarea should render");

    const modelInput = findAll(
      container,
      (n) =>
        n.tagName === "INPUT" &&
        n.getAttribute("id")?.endsWith("-model"),
    )[0];
    assert.ok(modelInput, "Translation model input should render");

    await act(async () => {
      getReactProps(keyTextarea).onChange({
        target: { value: "sk-rotated-summary-key" },
      });
    });

    await act(async () => {
      getReactProps(modelInput).onChange({
        target: { value: "deepseek-reasoner" },
      });
    });

    const form = findAll(container, (n) => n.tagName === "FORM")[0];
    assert.ok(form, "Settings form should render");

    await act(async () => {
      getReactProps(form).onSubmit({ preventDefault() {} });
    });

    assert.ok(applied, "onApply should be invoked on valid summary submit");
    assert.equal(applied.deepseekKey, "sk-rotated-summary-key");
    assert.equal(applied.translationModel, "deepseek-reasoner");
    assert.equal(applied.geminiKey, "gm-saved-live-key");
    assert.equal(applied.deviceId, "usb-mic-42");
    assert.equal(applied.mode, "chunks");
    assert.equal(applied.liveModel, "gemini-3.5-transcribe-live");
    assert.equal(applied.chunkModel, "gemini-3.5-transcribe-custom");

    await act(async () => {
      rootNode.unmount();
    });
  } finally {
    restore();
  }
});

test("ConnectionSettings scope='import' shows Gemini key and translation fieldset, hides live controls, and preserves hidden live values on submit", async () => {
  const { ConnectionSettings } = await loadConnectionSettings();

  const html = renderToStaticMarkup(
    React.createElement(ConnectionSettings, {
      scope: "import",
      settings: baseSettings,
      configured: { gemini: false, deepseek: false },
      missingKeys: null,
      devices: [{ deviceId: "usb-mic-42", label: "USB Mic" }],
      locked: false,
      onApply: () => {},
      onClear: () => baseSettings,
    }),
  );

  assert.match(html, /Google AI Studio API Key/);
  assert.match(html, /翻译与总结模型服务/);
  assert.match(html, /自定义接口、流式、思考与并发/);
  assert.doesNotMatch(html, /麦克风设备/);
  assert.doesNotMatch(html, /转写方式/);
  assert.doesNotMatch(html, /Gemini 转写模型/);
  assert.doesNotMatch(html, /转写模式、/);

  const { fakeDoc, findAll, restore } = createFakeDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const container = fakeDoc.createElement("div");
    fakeDoc.body.appendChild(container);
    const rootNode = createRoot(container);

    let applied = null;
    await act(async () => {
      rootNode.render(
        React.createElement(ConnectionSettings, {
          scope: "import",
          settings: { ...baseSettings, geminiKey: "" },
          configured: { gemini: false, deepseek: false },
          missingKeys: null,
          devices: [],
          locked: false,
          onApply: (next) => {
            applied = next;
          },
          onClear: () => baseSettings,
        }),
      );
    });

    const geminiInput = findAll(
      container,
      (n) =>
        n.tagName === "INPUT" &&
        n.getAttribute("id")?.endsWith("-gemini-key"),
    )[0];
    assert.ok(geminiInput, "Gemini API key input should render in import scope");

    await act(async () => {
      getReactProps(geminiInput).onChange({
        target: { value: "  gm-import-new-key  " },
      });
    });

    const form = findAll(container, (n) => n.tagName === "FORM")[0];
    await act(async () => {
      getReactProps(form).onSubmit({ preventDefault() {} });
    });

    assert.ok(applied, "onApply should be invoked on valid import submit");
    assert.equal(applied.geminiKey, "gm-import-new-key");
    assert.equal(applied.deviceId, "usb-mic-42");
    assert.equal(applied.mode, "chunks");
    assert.equal(applied.liveModel, "gemini-3.5-transcribe-live");
    assert.equal(applied.chunkModel, "gemini-3.5-transcribe-custom");

    await act(async () => {
      rootNode.unmount();
    });
  } finally {
    restore();
  }
});

test("ConnectionSettings defaults to scope='live' and renders all live controls", async () => {
  const { ConnectionSettings } = await loadConnectionSettings();

  const html = renderToStaticMarkup(
    React.createElement(ConnectionSettings, {
      settings: baseSettings,
      configured: { gemini: false, deepseek: false },
      missingKeys: null,
      devices: [{ deviceId: "usb-mic-42", label: "USB Mic" }],
      locked: false,
      onApply: () => {},
      onClear: () => baseSettings,
    }),
  );

  assert.match(html, /连接课堂模型/);
  assert.match(html, /Google AI Studio API Key/);
  assert.match(html, /麦克风设备/);
  assert.match(html, /转写方式/);
  assert.match(html, /Gemini 转写模型/);
  assert.match(html, /转写模式、自定义接口、流式、思考与并发/);
});

test("RecordsShell renders persistent 连接设置 trigger when onOpenSettings is provided and invokes it on click", async () => {
  const { RecordsShell } = await loadRecordsShell();

  const withoutSettingsHtml = renderToStaticMarkup(
    React.createElement(RecordsShell, null, React.createElement("div", null, "body")),
  );
  assert.doesNotMatch(withoutSettingsHtml, /连接设置/);

  const { fakeDoc, findAll, restore } = createFakeDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const container = fakeDoc.createElement("div");
    fakeDoc.body.appendChild(container);
    const rootNode = createRoot(container);

    let clicks = 0;
    await act(async () => {
      rootNode.render(
        React.createElement(
          RecordsShell,
          { onOpenSettings: () => { clicks += 1; } },
          React.createElement("div", null, "records"),
        ),
      );
    });

    const settingsBtn = findAll(
      container,
      (n) => n.tagName === "BUTTON" && n.textContent.includes("连接设置"),
    )[0];
    assert.ok(settingsBtn, "RecordsShell should render 连接设置 button");

    await act(async () => {
      getReactProps(settingsBtn).onClick();
    });
    assert.equal(clicks, 1);

    await act(async () => {
      rootNode.unmount();
    });
  } finally {
    restore();
  }
});

test("ImportMediaDialog preserves selected file and classroom title when opening settings and clears missing-key warning after save", async () => {
  const { ImportMediaDialog } = await loadImportMediaDialog();
  const { fakeDoc, findAll, restore } = createFakeDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const container = fakeDoc.createElement("div");
    fakeDoc.body.appendChild(container);
    const rootNode = createRoot(container);

    const openChanges = [];
    let settingsOpens = 0;
    const renderDialog = (missingGeminiKey) =>
      React.createElement(ImportMediaDialog, {
        open: true,
        onOpenChange: (next) => openChanges.push(next),
        canAppendCurrent: false,
        missingConnectionKeys: missingGeminiKey
          ? { gemini: true, translation: false }
          : null,
        onOpenSettings: () => {
          settingsOpens += 1;
        },
        onRunImport: async () => ({
          phase: "completed",
          cancelled: false,
          savedSegments: 1,
          queuedSegments: 0,
          failedTranslations: 0,
          transcribedSegments: 1,
        }),
        onCancelImport: () => {},
      });

    await act(async () => {
      rootNode.render(renderDialog(true));
    });

    // Pick a file via the hidden file input
    const fileInput = findAll(
      container,
      (n) =>
        n.tagName === "INPUT" &&
        (n.type === "file" || n.getAttribute("type") === "file"),
    )[0];
    assert.ok(fileInput, "File input should exist");

    const sampleFile = {
      name: "MIT-6S191-Lecture04.mp3",
      size: 2048,
      type: "audio/mpeg",
    };

    await act(async () => {
      getReactProps(fileInput).onChange({
        target: { files: [sampleFile], value: "C:\\fakepath\\MIT-6S191-Lecture04.mp3" },
      });
    });

    // Customize classroom title
    const titleInput = findAll(
      container,
      (n) => n.tagName === "INPUT" && n.getAttribute("id") === "import-lecture-title",
    )[0];
    assert.ok(titleInput, "Classroom title input should exist");

    await act(async () => {
      getReactProps(titleInput).onChange({
        target: { value: "Deep Generative Modeling" },
      });
    });

    // Click 打开连接设置 inside the missing Gemini key notice
    const openSettingsBtn = findAll(
      container,
      (n) => n.tagName === "BUTTON" && n.textContent.includes("打开连接设置"),
    )[0];
    assert.ok(openSettingsBtn, "打开连接设置 button should render when Gemini key is missing");

    await act(async () => {
      getReactProps(openSettingsBtn).onClick();
    });

    assert.equal(settingsOpens, 1, "Clicking 打开连接设置 should invoke onOpenSettings");
    assert.deepEqual(
      openChanges,
      [],
      "Clicking 打开连接设置 must not close or reset ImportMediaDialog",
    );
    assert.match(container.textContent, /MIT-6S191-Lecture04\.mp3/);
    assert.equal(getReactProps(titleInput).value, "Deep Generative Modeling");

    // Simulate saving Gemini key in ConnectionSettings -> missingGeminiKey becomes false
    await act(async () => {
      rootNode.render(renderDialog(false));
    });

    assert.doesNotMatch(container.textContent, /尚未配置 Gemini API Key/);
    assert.match(container.textContent, /MIT-6S191-Lecture04\.mp3/);
    assert.equal(getReactProps(titleInput).value, "Deep Generative Modeling");

    await act(async () => {
      rootNode.unmount();
    });
  } finally {
    restore();
  }
});

test("Records and record detail routes wire RecordsShell settings trigger and scoped ConnectionSettings dialogs", async () => {
  const [recordsSrc, detailSrc] = await Promise.all([
    readFile(path.join(root, "app/records/page.tsx"), "utf8"),
    readFile(path.join(root, "app/records/[id]/page.tsx"), "utf8"),
  ]);

  // /records wires RecordsShell + ImportMediaDialog to openSettingsDialog with explicit intents and mounts scope="import"
  assert.match(
    recordsSrc,
    /<RecordsShell[\s\S]*onOpenSettings=\{\(\) => openSettingsDialog\("manual"\)\}/,
  );
  assert.match(
    recordsSrc,
    /<ImportMediaDialog[\s\S]*onOpenSettings=\{\(\) => openSettingsDialog\("import"\)\}/,
  );
  assert.doesNotMatch(recordsSrc, /onOpenSettings=\{\(\) => router\.push\("\/"\)\}/);
  assert.match(
    recordsSrc,
    /<ConnectionSettings[\s\S]*scope="import"[\s\S]*entryIntent=\{settingsIntent\}[\s\S]*resolveMissingConnectionKeys\(importSettings, configured\)[\s\S]*saveConnectionSettings\(localStorage, nextSettings\)[\s\S]*setImportSettings\(nextSettings\)/,
  );

  // /records/[id] wires RecordsShell to openSettingsDialog("manual") and mounts scope="summary"
  assert.match(
    detailSrc,
    /<RecordsShell[\s\S]*onOpenSettings=\{\(\) => openSettingsDialog\("manual"\)\}/,
  );
  assert.match(
    detailSrc,
    /<ConnectionSettings[\s\S]*scope="summary"[\s\S]*entryIntent=\{settingsIntent\}/,
  );
});

test("ImportMediaDialog renders saved and queued counts separately on mid-run error without double-counting an overlapping segment", async () => {
  const { ImportMediaDialog } = await loadImportMediaDialog();
  const { fakeDoc, findAll, restore } = createFakeDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const container = fakeDoc.createElement("div");
    fakeDoc.body.appendChild(container);
    const rootNode = createRoot(container);

    const openedClassrooms = [];
    await act(async () => {
      rootNode.render(
        React.createElement(ImportMediaDialog, {
          open: true,
          onOpenChange: () => {},
          canAppendCurrent: false,
          missingConnectionKeys: null,
          onOpenClassroom: (id) => openedClassrooms.push(id),
          onRunImport: async ({ onProgress }) => {
            onProgress({
              phase: "error",
              completedChunks: 1,
              currentChunk: 2,
              totalChunks: 2,
              classroomId: "cls-overlap-dom",
              savedSegments: 1,
              queuedSegments: 1,
              failedTranslations: 0,
              transcribedSegments: 1,
            });
            throw new Error("Chunk two rejected by provider.");
          },
          onCancelImport: () => {},
        }),
      );
    });

    const fileInput = findAll(
      container,
      (n) =>
        n.tagName === "INPUT" &&
        (n.type === "file" || n.getAttribute("type") === "file"),
    )[0];
    await act(async () => {
      getReactProps(fileInput).onChange({
        target: {
          files: [{ name: "lecture-two-chunks.wav", size: 4096, type: "audio/wav" }],
          value: "C:\\fakepath\\lecture-two-chunks.wav",
        },
      });
    });

    const startBtn = findAll(
      container,
      (n) => n.tagName === "BUTTON" && n.textContent.includes("开始导入"),
    )[0];
    assert.ok(startBtn, "开始导入 button should render");

    await act(async () => {
      await getReactProps(startBtn).onClick();
    });

    assert.match(container.textContent, /Chunk two rejected by provider\./);
    assert.match(container.textContent, /已确认保存 1 段，待同步 1 段/);
    assert.doesNotMatch(container.textContent, /已保留\s*2\s*段/);

    const viewBtn = findAll(
      container,
      (n) => n.tagName === "BUTTON" && n.textContent.includes("查看已保留内容"),
    )[0];
    assert.ok(viewBtn, "查看已保留内容 recovery CTA should render");

    await act(async () => {
      getReactProps(viewBtn).onClick();
    });
    assert.deepEqual(openedClassrooms, ["cls-overlap-dom"]);

    await act(async () => {
      rootNode.unmount();
    });
  } finally {
    restore();
  }
});

test("ConnectionSettings renders custom vocabulary input in live, import, and summary scopes, enforces 1024-char limit, focuses on error, clears on reset, and disables when locked", async () => {
  const { ConnectionSettings } = await loadConnectionSettings();
  const settingsWithVocab = {
    ...baseSettings,
    customVocabulary: "CUDA, backpropagation = 反向传播",
  };

  // Live, import, and summary scopes all render custom vocabulary field with counter and hint
  for (const scope of ["live", "import", "summary"]) {
    const html = renderToStaticMarkup(
      React.createElement(ConnectionSettings, {
        scope,
        settings: settingsWithVocab,
        configured: { gemini: false, deepseek: false },
        missingKeys: null,
        devices: [],
        locked: false,
        onApply: () => {},
        onClear: () => baseSettings,
      }),
    );
    assert.match(html, /自定义词汇与术语提示/);
    assert.match(html, /CUDA, backpropagation = 反向传播/);
    assert.match(html, new RegExp(`${settingsWithVocab.customVocabulary.length} / 1024`));
    if (scope === "summary") {
      assert.doesNotMatch(html, /Google AI Studio API Key/);
      assert.doesNotMatch(html, /麦克风设备/);
      assert.doesNotMatch(html, /在浏览器本地保留录音与导入音频/);
    }
  }

  // Interactive test: edit multiline value, clear value, reject >1024 chars, lock when recording, edit/validate/clear in summary scope
  const { fakeDoc, findAll, restore } = createFakeDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const container = fakeDoc.createElement("div");
    fakeDoc.body.appendChild(container);
    const rootNode = createRoot(container);

    let applied = null;
    await act(async () => {
      rootNode.render(
        React.createElement(ConnectionSettings, {
          scope: "live",
          settings: { ...baseSettings, customVocabulary: "" },
          configured: { gemini: false, deepseek: false },
          missingKeys: null,
          devices: [],
          locked: false,
          onApply: (next) => {
            applied = next;
          },
          onClear: () => ({ ...baseSettings, customVocabulary: "" }),
        }),
      );
    });

    const vocabTextarea = findAll(
      container,
      (n) =>
        n.tagName === "TEXTAREA" &&
        n.getAttribute("id")?.endsWith("-custom-vocabulary"),
    )[0];
    assert.ok(vocabTextarea, "Custom vocabulary textarea should render in live scope");
    assert.equal(vocabTextarea.disabled, false);

    // Multiline entry updates live counter and submits
    const multilineVocab = "CUDA, backpropagation = 反向传播\neigenvalue = 特征值";
    await act(async () => {
      getReactProps(vocabTextarea).onChange({ target: { value: multilineVocab } });
    });
    assert.match(container.textContent, new RegExp(`${multilineVocab.length} / 1024`));

    const form = findAll(container, (n) => n.tagName === "FORM")[0];
    await act(async () => {
      getReactProps(form).onSubmit({ preventDefault() {} });
    });
    assert.equal(applied?.customVocabulary, multilineVocab);

    // Exceeding 1024 chars is blocked with inline error and focuses textarea
    applied = null;
    fakeDoc.activeElement = null;
    await act(async () => {
      getReactProps(vocabTextarea).onChange({ target: { value: "x".repeat(1025) } });
    });
    await act(async () => {
      getReactProps(form).onSubmit({ preventDefault() {} });
    });
    assert.equal(applied, null);
    assert.match(container.textContent, /1024/);
    assert.equal(fakeDoc.activeElement, vocabTextarea);

    // Clearing the field submits empty string
    await act(async () => {
      getReactProps(vocabTextarea).onChange({ target: { value: "" } });
    });
    await act(async () => {
      getReactProps(form).onSubmit({ preventDefault() {} });
    });
    assert.equal(applied?.customVocabulary, "");

    // Locked recording disables editing
    await act(async () => {
      rootNode.render(
        React.createElement(ConnectionSettings, {
          scope: "live",
          settings: settingsWithVocab,
          configured: { gemini: false, deepseek: false },
          missingKeys: null,
          devices: [],
          locked: true,
          onApply: () => {},
          onClear: () => baseSettings,
        }),
      );
    });
    const lockedTextarea = findAll(
      container,
      (n) =>
        n.tagName === "TEXTAREA" &&
        n.getAttribute("id")?.endsWith("-custom-vocabulary"),
    )[0];
    assert.equal(lockedTextarea.disabled, true);

    await act(async () => {
      rootNode.unmount();
    });

    // Fresh mount in summary scope: prefilled value preserved when untouched, edited value persisted, >1024 blocked & focused, clear resets textarea
    const summaryContainer = fakeDoc.createElement("div");
    fakeDoc.body.appendChild(summaryContainer);
    const summaryRoot = createRoot(summaryContainer);

    let summaryApplied = null;
    await act(async () => {
      summaryRoot.render(
        React.createElement(ConnectionSettings, {
          scope: "summary",
          settings: settingsWithVocab,
          configured: { gemini: false, deepseek: false },
          missingKeys: null,
          devices: [],
          locked: false,
          onApply: (next) => {
            summaryApplied = next;
          },
          onClear: () => ({ ...baseSettings, customVocabulary: "" }),
        }),
      );
    });

    const summaryVocabTextarea = findAll(
      summaryContainer,
      (n) =>
        n.tagName === "TEXTAREA" &&
        n.getAttribute("id")?.endsWith("-custom-vocabulary"),
    )[0];
    assert.ok(
      summaryVocabTextarea,
      "Custom vocabulary textarea should render in summary scope",
    );
    assert.equal(
      getReactProps(summaryVocabTextarea).value,
      settingsWithVocab.customVocabulary,
    );

    // Submitting without touching vocabulary preserves existing customVocabulary
    const summaryForm = findAll(summaryContainer, (n) => n.tagName === "FORM")[0];
    await act(async () => {
      getReactProps(summaryForm).onSubmit({ preventDefault() {} });
    });
    assert.equal(
      summaryApplied?.customVocabulary,
      settingsWithVocab.customVocabulary,
    );

    // Editing customVocabulary in summary scope persists the updated value
    const updatedSummaryVocab = "eigenvalue = 特征值\nTransformer = 变换器";
    await act(async () => {
      getReactProps(summaryVocabTextarea).onChange({
        target: { value: updatedSummaryVocab },
      });
    });
    await act(async () => {
      getReactProps(summaryForm).onSubmit({ preventDefault() {} });
    });
    assert.equal(summaryApplied?.customVocabulary, updatedSummaryVocab);

    // Exceeding 1024 chars in summary scope blocks submit, shows error, and focuses textarea
    summaryApplied = null;
    fakeDoc.activeElement = null;
    await act(async () => {
      getReactProps(summaryVocabTextarea).onChange({
        target: { value: "y".repeat(1025) },
      });
    });
    await act(async () => {
      getReactProps(summaryForm).onSubmit({ preventDefault() {} });
    });
    assert.equal(summaryApplied, null);
    assert.match(summaryContainer.textContent, /1024/);
    assert.equal(fakeDoc.activeElement, summaryVocabTextarea);

    // Clearing settings resets customVocabulary to empty string in visible textarea
    const confirmClearBtn = findAll(
      summaryContainer,
      (n) => n.tagName === "BUTTON" && n.textContent.includes("确认清除"),
    )[0];
    assert.ok(confirmClearBtn, "Confirm clear button should render");
    await act(async () => {
      getReactProps(confirmClearBtn).onClick();
    });
    assert.equal(getReactProps(summaryVocabTextarea).value, "");
    assert.match(summaryContainer.textContent, /0 \/ 1024/);

    await act(async () => {
      summaryRoot.unmount();
    });
  } finally {
    restore();
  }
});

test("ConnectionSettings maps all five SettingsEntryIntent values to dedicated banners, labels, icons, and shouldContinue flags", async () => {
  const { ConnectionSettings } = await loadConnectionSettings();

  const cases = [
    {
      entryIntent: "live-start",
      scope: "live",
      missingKeys: { gemini: true, translation: true },
      bannerPattern:
        /开始听讲前，请先填写 Google AI Studio API Key（Gemini 转写） 和 翻译与总结 API Key。保存后将立即开始听讲。/,
      submitLabel: "保存并开始听讲",
      iconClass: "lucide-play",
      shouldContinue: true,
    },
    {
      entryIntent: "import",
      scope: "import",
      missingKeys: { gemini: true, translation: true },
      bannerPattern:
        /导入音视频前，请先填写 Google AI Studio API Key（Gemini 转写） 和 翻译与总结 API Key。保存后将返回导入窗口。/,
      submitLabel: "保存并返回导入",
      iconClass: "lucide-check",
      shouldContinue: false,
    },
    {
      entryIntent: "summary",
      scope: "summary",
      missingKeys: null,
      bannerPattern:
        /生成课堂总结前，请先填写翻译与总结 API Key。保存后将立即开始生成总结。/,
      submitLabel: "保存并生成总结",
      iconClass: "lucide-sparkles",
      shouldContinue: true,
    },
    {
      entryIntent: "chat",
      scope: "summary",
      missingKeys: null,
      bannerPattern:
        /使用课堂 AI 问答前，请先填写翻译与总结 API Key。保存后将返回 AI 问答。/,
      submitLabel: "保存并返回问答",
      iconClass: "lucide-check",
      shouldContinue: false,
    },
    {
      entryIntent: "manual",
      scope: "live",
      missingKeys: null,
      bannerPattern: null,
      submitLabel: "保存并应用",
      iconClass: "lucide-check",
      shouldContinue: false,
    },
  ];

  for (const tc of cases) {
    const html = renderToStaticMarkup(
      React.createElement(ConnectionSettings, {
        scope: tc.scope,
        entryIntent: tc.entryIntent,
        settings: baseSettings,
        configured: { gemini: false, deepseek: false },
        missingKeys: tc.missingKeys,
        devices: [],
        locked: false,
        onApply: () => {},
        onClear: () => baseSettings,
      }),
    );

    if (tc.bannerPattern) {
      assert.match(html, /class="setup-banner" role="alert"/);
      assert.match(html, tc.bannerPattern);
    } else {
      assert.doesNotMatch(html, /class="setup-banner"/);
    }
    assert.match(html, new RegExp(tc.submitLabel));
    assert.match(
      html,
      new RegExp(
        `<button type="submit" class="primary-btn">[\\s\\S]*${tc.iconClass}[\\s\\S]*${tc.submitLabel}`,
      ),
    );
  }

  // Interactive submit verifies shouldContinue for all 5 intents
  const { fakeDoc, findAll, restore } = createFakeDom();
  try {
    const { createRoot } = await import("react-dom/client");
    for (const tc of cases) {
      const container = fakeDoc.createElement("div");
      fakeDoc.body.appendChild(container);
      const rootNode = createRoot(container);

      let received = null;
      await act(async () => {
        rootNode.render(
          React.createElement(ConnectionSettings, {
            scope: tc.scope,
            entryIntent: tc.entryIntent,
            settings: baseSettings,
            configured: { gemini: false, deepseek: false },
            missingKeys: tc.missingKeys,
            devices: [],
            locked: false,
            onApply: (next, shouldContinue) => {
              received = { next, shouldContinue };
            },
            onClear: () => baseSettings,
          }),
        );
      });

      const form = findAll(container, (n) => n.tagName === "FORM")[0];
      await act(async () => {
        getReactProps(form).onSubmit({ preventDefault() {} });
      });

      assert.ok(received, `onApply should be called for intent=${tc.entryIntent}`);
      assert.equal(
        received.shouldContinue,
        tc.shouldContinue,
        `shouldContinue mismatch for intent=${tc.entryIntent}`,
      );

      await act(async () => {
        rootNode.unmount();
      });
      fakeDoc.body.removeChild(container);
    }
  } finally {
    restore();
  }
});

test("ConnectionSettings enforces Gemini key validation for import and live-start intents while allowing chat and summary intents to save translation-only keys", async () => {
  const { ConnectionSettings } = await loadConnectionSettings();
  const { fakeDoc, findAll, restore } = createFakeDom();

  try {
    const { createRoot } = await import("react-dom/client");

    // 1. Import intent blocks empty Gemini key, focuses input, then saves with shouldContinue=false once filled
    const importContainer = fakeDoc.createElement("div");
    fakeDoc.body.appendChild(importContainer);
    const importRoot = createRoot(importContainer);

    let importApply = null;
    await act(async () => {
      importRoot.render(
        React.createElement(ConnectionSettings, {
          scope: "import",
          entryIntent: "import",
          settings: { ...baseSettings, geminiKey: "" },
          configured: { gemini: false, deepseek: false },
          missingKeys: { gemini: true, translation: false },
          devices: [],
          locked: false,
          onApply: (next, shouldContinue) => {
            importApply = { next, shouldContinue };
          },
          onClear: () => baseSettings,
        }),
      );
    });

    const importForm = findAll(importContainer, (n) => n.tagName === "FORM")[0];
    const importGeminiInput = findAll(
      importContainer,
      (n) => n.tagName === "INPUT" && n.getAttribute("id")?.endsWith("-gemini-key"),
    )[0];
    assert.ok(importGeminiInput, "Gemini key input should render for import intent");

    fakeDoc.activeElement = null;
    await act(async () => {
      getReactProps(importForm).onSubmit({ preventDefault() {} });
    });
    assert.equal(importApply, null, "Import intent must block empty Gemini key");
    assert.match(importContainer.textContent, /请填写 Google AI Studio API Key（Gemini）。/);
    assert.equal(fakeDoc.activeElement, importGeminiInput);

    await act(async () => {
      getReactProps(importGeminiInput).onChange({ target: { value: "gm-import-valid" } });
    });
    await act(async () => {
      getReactProps(importForm).onSubmit({ preventDefault() {} });
    });
    assert.ok(importApply, "Import intent should submit once Gemini key is provided");
    assert.equal(importApply.next.geminiKey, "gm-import-valid");
    assert.equal(importApply.shouldContinue, false);

    await act(async () => {
      importRoot.unmount();
    });
    fakeDoc.body.removeChild(importContainer);

    // 2. Live-start intent blocks empty Gemini key and calls onApply(..., true) once filled
    const liveContainer = fakeDoc.createElement("div");
    fakeDoc.body.appendChild(liveContainer);
    const liveRoot = createRoot(liveContainer);

    let liveApply = null;
    await act(async () => {
      liveRoot.render(
        React.createElement(ConnectionSettings, {
          scope: "live",
          entryIntent: "live-start",
          settings: { ...baseSettings, geminiKey: "" },
          configured: { gemini: false, deepseek: false },
          missingKeys: { gemini: true, translation: false },
          devices: [],
          locked: false,
          onApply: (next, shouldContinue) => {
            liveApply = { next, shouldContinue };
          },
          onClear: () => baseSettings,
        }),
      );
    });

    const liveForm = findAll(liveContainer, (n) => n.tagName === "FORM")[0];
    const liveGeminiInput = findAll(
      liveContainer,
      (n) => n.tagName === "INPUT" && n.getAttribute("id")?.endsWith("-gemini-key"),
    )[0];

    await act(async () => {
      getReactProps(liveForm).onSubmit({ preventDefault() {} });
    });
    assert.equal(liveApply, null, "Live-start intent must block empty Gemini key");

    await act(async () => {
      getReactProps(liveGeminiInput).onChange({ target: { value: "gm-live-valid" } });
    });
    await act(async () => {
      getReactProps(liveForm).onSubmit({ preventDefault() {} });
    });
    assert.ok(liveApply, "Live-start intent should submit once Gemini key is provided");
    assert.equal(liveApply.next.geminiKey, "gm-live-valid");
    assert.equal(liveApply.shouldContinue, true);

    await act(async () => {
      liveRoot.unmount();
    });
    fakeDoc.body.removeChild(liveContainer);

    // 3. Chat and summary intents in scope="live" do NOT require Gemini key when missingKeys is null
    for (const intent of ["chat", "summary"]) {
      const container = fakeDoc.createElement("div");
      fakeDoc.body.appendChild(container);
      const rootNode = createRoot(container);

      let applied = null;
      await act(async () => {
        rootNode.render(
          React.createElement(ConnectionSettings, {
            scope: "live",
            entryIntent: intent,
            settings: { ...baseSettings, geminiKey: "" },
            configured: { gemini: false, deepseek: false },
            missingKeys: null,
            devices: [],
            locked: false,
            onApply: (next, shouldContinue) => {
              applied = { next, shouldContinue };
            },
            onClear: () => baseSettings,
          }),
        );
      });

      const form = findAll(container, (n) => n.tagName === "FORM")[0];
      await act(async () => {
        getReactProps(form).onSubmit({ preventDefault() {} });
      });
      assert.ok(applied, `${intent} intent should allow saving without Gemini key`);
      assert.equal(applied.shouldContinue, intent === "summary");

      await act(async () => {
        rootNode.unmount();
      });
      fakeDoc.body.removeChild(container);
    }
  } finally {
    restore();
  }
});

test("Route pages wire explicit SettingsEntryIntent for chat, import, summary, live-start, and manual flows and reset state on close/apply", async () => {
  const [liveSrc, recordsSrc, detailSrc] = await Promise.all([
    readFile(path.join(root, "app/page.tsx"), "utf8"),
    readFile(path.join(root, "app/records/page.tsx"), "utf8"),
    readFile(path.join(root, "app/records/[id]/page.tsx"), "utf8"),
  ]);

  // Live classroom page (/)
  assert.match(liveSrc, /<LectureChatContainer[\s\S]*onOpenSettings=\{openChatSettings\}/);
  assert.match(liveSrc, /const openChatSettings = useCallback\(\(\) => \{\s*setStartPrompt\(null\);\s*setSettingsIntent\("chat"\);/);
  assert.match(liveSrc, /<ImportMediaDialog[\s\S]*onOpenSettings=\{openImportSettings\}/);
  assert.match(liveSrc, /function openImportSettings\(\) \{\s*setStartPrompt\(importMissingKeys\);\s*setSettingsIntent\("import"\);/);
  assert.match(liveSrc, /setSettingsIntent\("live-start"\)/);
  assert.match(
    liveSrc,
    /if \(shouldContinue\) \{\s*if \(activeIntent === "summary"\) \{\s*void summary\.start\(nextSettings\);\s*\} else if \(activeIntent === "live-start"\) \{\s*void c\.start\(\);\s*\}\s*\}/,
  );

  // Records list page (/records)
  assert.match(recordsSrc, /setSettingsIntent\("manual"\);\s*setSettingsMissingKeys\(null\);/);

  // Record detail page (/records/[id])
  assert.match(detailSrc, /const handleOpenChatSettings = useCallback\(\(\) => \{\s*openSettingsDialog\("chat"\);/);
  assert.match(detailSrc, /<SummaryActionControls[\s\S]*onOpenSettings=\{\(\) => openSettingsDialog\("summary"\)\}/);
  assert.match(
    detailSrc,
    /if \(shouldContinue && activeIntent === "summary"\) \{\s*void summary\.start\(nextSettings\);\s*\}/,
  );
});
