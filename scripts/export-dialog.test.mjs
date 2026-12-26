import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const asModule = (code) =>
  "data:text/javascript;base64," + Buffer.from(code).toString("base64");

function createFakeDom() {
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
      const i = this.parentNode.childNodes.indexOf(this);
      return i >= 0 ? this.parentNode.childNodes[i + 1] || null : null;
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
      const i = this.childNodes.indexOf(ref);
      child.parentNode = this;
      if (i < 0) this.childNodes.push(child);
      else this.childNodes.splice(i, 0, child);
      return child;
    }
    removeChild(child) {
      const i = this.childNodes.indexOf(child);
      if (i >= 0) this.childNodes.splice(i, 1);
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
    dispatchEvent(event) {
      const listeners = this._listeners.get(event.type);
      if (listeners) {
        for (const fn of [...listeners]) fn(event);
      }
      if (event.bubbles && this.parentNode) {
        this.parentNode.dispatchEvent(event);
      }
      return true;
    }
    get textContent() {
      return this.childNodes.map((c) => c.textContent).join("");
    }
    set textContent(v) {
      this.childNodes = [];
      if (v !== "" && v != null) {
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
    get data() {
      return this._v;
    }
    set data(v) {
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
      this.checked = false;
      this.className = "";
      this.value = "";
      this.type = "";
    }
    setAttribute(k, v) {
      const val = String(v);
      this.attributes.set(k, val);
      if (k === "class") this.className = val;
      if (k === "disabled") this.disabled = true;
      if (k === "value") this.value = val;
      if (k === "type") this.type = val;
      if (k === "checked") this.checked = val !== "false";
    }
    removeAttribute(k) {
      this.attributes.delete(k);
      if (k === "disabled") this.disabled = false;
      if (k === "checked") this.checked = false;
    }
    getAttribute(k) {
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    focus() {
      if (this.ownerDocument) this.ownerDocument.activeElement = this;
    }
    click() {
      if (this.disabled) return;
      if (this.tagName === "INPUT" && this.type === "checkbox") {
        this.checked = !this.checked;
      }
      this.dispatchEvent({
        type: "click",
        bubbles: true,
        target: this,
        currentTarget: this,
        preventDefault() {},
        stopPropagation() {},
      });
    }
    keyDown(key) {
      let prevented = false;
      this.dispatchEvent({
        type: "keydown",
        key,
        bubbles: true,
        target: this,
        currentTarget: this,
        preventDefault() {
          prevented = true;
        },
        stopPropagation() {},
      });
      return prevented;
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

  const fakeWindow = {
    document: fakeDoc,
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeIFrameElement,
    addEventListener() {},
    removeEventListener() {},
  };

  return { fakeWindow, fakeDoc, FakeElement, FakeIFrameElement };
}

function findAll(root, predicate, out = []) {
  if (predicate(root)) out.push(root);
  for (const child of root.childNodes || []) findAll(child, predicate, out);
  return out;
}

const reactUrl = import.meta.resolve("react");
const lucideUrl = import.meta.resolve("lucide-react");

async function compileTs(relativePath, replacements = []) {
  let source = await readFile(new URL(relativePath, import.meta.url), "utf8");
  source = source.replace(/^"use client";\s*/m, "");
  source = source.replaceAll('"react"', JSON.stringify(reactUrl));
  source = source.replaceAll('"lucide-react"', JSON.stringify(lucideUrl));
  for (const [from, to] of replacements) {
    source = source.replaceAll(from, to);
  }
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
      jsx: ts.JsxEmit.React,
    },
  }).outputText;
  return `import React from ${JSON.stringify(reactUrl)};\n${compiled}`;
}

const abortableSleepUrl = asModule(
  await compileTs("../lib/abortable-sleep.ts"),
);
const classroomPollingUrl = asModule(
  await compileTs("../lib/classroom-polling.ts"),
);
const classroomTypesUrl = asModule(
  await compileTs("../lib/classroom-types.ts"),
);
const semanticTranslationUrl = asModule(
  await compileTs("../lib/semantic-translation.ts", [
    ["./classroom-types", classroomTypesUrl],
  ]),
);
const classroomClientUrl = asModule(
  await compileTs("../lib/classroom-client.ts", [
    ["./abortable-sleep", abortableSleepUrl],
    ["./classroom-types", classroomTypesUrl],
    ["./classroom-polling", classroomPollingUrl],
    ["./semantic-translation", semanticTranslationUrl],
  ]),
);
const navGuardUrl = asModule(await compileTs("../lib/navigation-guard.ts"));
const liveStatusRegionUrl = asModule(
  await compileTs("../components/live-status-region.tsx"),
);
const recoveryBannerUrl = asModule(
  await compileTs("../components/recovery-banner.tsx", [
    ["@/lib/classroom-client", classroomClientUrl],
    ["@/lib/navigation-guard", navGuardUrl],
  ]),
);
const dialogStubUrl = asModule(`
  import React from ${JSON.stringify(reactUrl)};
  export function Dialog({ open, children }) {
    return open ? React.createElement("div", { role: "dialog" }, children) : null;
  }
  export function DialogContent({ className, children }) {
    return React.createElement("div", { className }, children);
  }
  export function DialogTitle({ className, children }) {
    return React.createElement("h2", { className }, children);
  }
  export function DialogDescription({ className, children }) {
    return React.createElement("p", { className }, children);
  }
`);
const switchStubUrl = asModule(`
  import React from ${JSON.stringify(reactUrl)};
  export function Switch({ checked, disabled, onCheckedChange }) {
    return React.createElement("button", {
      type: "button",
      role: "switch",
      "aria-checked": checked ? "true" : "false",
      disabled,
      onClick: () => {
        if (!disabled) onCheckedChange?.(!checked);
      },
    });
  }
`);

const { ClassroomExportDialog } = await import(
  asModule(
    await compileTs("../components/classroom-export-dialog.tsx", [
      ["@/components/ui/dialog", dialogStubUrl],
      ["@/components/ui/switch", switchStubUrl],
      ["@/components/live-status-region", liveStatusRegionUrl],
      ["@/components/recovery-banner", recoveryBannerUrl],
      ["@/lib/classroom-client", classroomClientUrl],
    ]),
  )
);

function makeClassroomData(id, title) {
  return {
    classroom: {
      id,
      title,
      notes: `Notes for ${title}`,
    },
    segments: [
      {
        id: `${id}-seg-1`,
        offset_ms: 1000,
        english: `Hello from ${title}.`,
        chinese: `来自 ${title} 的问候。`,
      },
    ],
    analyses: [
      {
        id: `${id}-ana-1`,
        title: "Summary",
        content: `Summary for ${title}`,
        created_at: "2026-01-01T00:00:00.000Z",
      },
    ],
    nextCursor: null,
  };
}

async function withMountedDialog(run) {
  const { act, createElement: h } = await import("react");
  const { fakeWindow, fakeDoc, FakeElement, FakeIFrameElement } =
    createFakeDom();

  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  const prevHTMLIFrameElement = globalThis.HTMLIFrameElement;
  const prevActEnv = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const prevNavigatorDesc = Object.getOwnPropertyDescriptor(
    globalThis,
    "navigator",
  );

  globalThis.window = fakeWindow;
  globalThis.document = fakeDoc;
  globalThis.HTMLElement = FakeElement;
  globalThis.HTMLIFrameElement = FakeIFrameElement;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  let clipboardImpl = async () => {};
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      userAgent: "node",
      clipboard: {
        writeText: (text) => clipboardImpl(text),
      },
    },
  });

  const { createRoot } = await import("react-dom/client");
  const container = fakeDoc.createElement("div");
  fakeDoc.body.appendChild(container);
  const root = createRoot(container);

  const render = async (props) => {
    await act(async () => {
      root.render(h(ClassroomExportDialog, props));
    });
  };

  try {
    await run({
      act,
      container,
      fakeDoc,
      render,
      setClipboardImpl(fn) {
        clipboardImpl = fn;
      },
    });
  } finally {
    await act(async () => {
      root.unmount();
    });
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.HTMLElement = prevHTMLElement;
    globalThis.HTMLIFrameElement = prevHTMLIFrameElement;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    if (prevNavigatorDesc) {
      Object.defineProperty(globalThis, "navigator", prevNavigatorDesc);
    } else {
      delete globalThis.navigator;
    }
  }
}

function findButtonByText(root, text) {
  return findAll(
    root,
    (node) => node.tagName === "BUTTON" && node.textContent.includes(text),
  )[0];
}

function findDialogErrorBanner(root) {
  return findAll(
    root,
    (node) =>
      node.tagName === "DIV" &&
      node.getAttribute("role") === "alert" &&
      node.className.includes("dialog-error-banner"),
  )[0];
}

function findLiveStatus(root) {
  return findAll(
    root,
    (node) =>
      node.tagName === "DIV" &&
      node.getAttribute("role") === "status" &&
      node.className.includes("sr-only"),
  )[0];
}

test("ClassroomExportDialog renders inline RecoveryBanner for copy, download, and print failures with HTML fallback recovery", async () => {
  await withMountedDialog(async ({ act, container, render, setClipboardImpl }) => {
    const downloads = [];
    let shouldThrowDownload = false;
    let printResult = false;
    let shouldThrowPrint = false;

    const baseProps = {
      open: true,
      onOpenChange: () => {},
      data: makeClassroomData("cls-1", "Systems Lecture"),
      onDownload: (data, options) => {
        if (shouldThrowDownload) {
          throw new Error("磁盘空间不足，无法导出");
        }
        downloads.push({ data, options });
      },
      onPrint: () => {
        if (shouldThrowPrint) {
          throw new Error("Print blocked");
        }
        return printResult;
      },
    };

    await render(baseProps);
    assert.equal(findDialogErrorBanner(container), undefined);

    // 1. Copy rejection -> inline error banner with dismiss button
    setClipboardImpl(async () => {
      throw new Error("Clipboard denied");
    });
    const copyBtn = findButtonByText(container, "复制内容");
    await act(async () => {
      copyBtn.click();
    });
    let banner = findDialogErrorBanner(container);
    assert.ok(banner, "Expected inline dialog-error-banner on copy failure");
    assert.match(banner.textContent, /复制未成功/);
    const dismissBtn = findAll(
      banner,
      (n) => n.tagName === "BUTTON" && n.getAttribute("aria-label") === "关闭提示",
    )[0];
    assert.ok(dismissBtn, "Expected dismiss button inside inline error banner");
    await act(async () => {
      dismissBtn.click();
    });
    assert.equal(findDialogErrorBanner(container), undefined);

    // 2. Download exception -> inline error banner with retry button
    shouldThrowDownload = true;
    const downloadMdBtn = findButtonByText(container, "下载 .md 文件");
    await act(async () => {
      downloadMdBtn.click();
    });
    banner = findDialogErrorBanner(container);
    assert.ok(banner, "Expected inline dialog-error-banner on download failure");
    assert.match(banner.textContent, /磁盘空间不足，无法导出/);
    assert.ok(findButtonByText(banner, "重试下载"));

    // Retry download succeeds -> clears banner and shows download feedback
    shouldThrowDownload = false;
    await act(async () => {
      findButtonByText(banner, "重试下载").click();
    });
    assert.equal(findDialogErrorBanner(container), undefined);
    assert.equal(downloads.length, 1);
    assert.equal(downloads[0].options.format, "md");
    assert.ok(findButtonByText(container, "已开始下载"));
    assert.match(findLiveStatus(container).textContent, /已开始下载.*\.md/);

    // 3. Switch to HTML format and fail print (returns false)
    const htmlChip = findButtonByText(container, "打印 / PDF");
    await act(async () => {
      htmlChip.click();
    });
    const printBtn = findButtonByText(container, "打印 / 导出 PDF");
    await act(async () => {
      printBtn.click();
    });
    banner = findDialogErrorBanner(container);
    assert.ok(banner, "Expected inline dialog-error-banner on print failure");
    assert.match(banner.textContent, /未能打开打印窗口/);
    const fallbackBtn = findButtonByText(banner, "下载 .html");
    assert.ok(fallbackBtn, "Expected HTML download recovery button in print error banner");

    // Clicking print failure recovery downloads HTML and clears error
    await act(async () => {
      fallbackBtn.click();
    });
    assert.equal(findDialogErrorBanner(container), undefined);
    assert.equal(downloads.length, 2);
    assert.equal(downloads[1].options.format, "html");
    assert.ok(findButtonByText(container, "已开始下载"));
    assert.match(findLiveStatus(container).textContent, /已开始下载.*\.html/);

    // 4. Print throwing an exception also shows inline error banner
    shouldThrowPrint = true;
    await act(async () => {
      findButtonByText(container, "打印 / 导出 PDF").click();
    });
    banner = findDialogErrorBanner(container);
    assert.ok(banner, "Expected inline dialog-error-banner when onPrint throws");
    assert.ok(findButtonByText(banner, "下载 .html"));
  });
});

test("ClassroomExportDialog shows 2s transient feedback for download and print and clears timer on option change", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });

  await withMountedDialog(async ({ act, container, render }) => {
    const baseProps = {
      open: true,
      onOpenChange: () => {},
      data: makeClassroomData("cls-2", "ML Foundations"),
      onDownload: () => {},
      onPrint: () => true,
    };

    await render(baseProps);

    // Download shows visible confirmation for 2 seconds and announces in LiveStatusRegion
    await act(async () => {
      findButtonByText(container, "下载 .md 文件").click();
    });
    assert.ok(findButtonByText(container, "已开始下载"));
    assert.match(findLiveStatus(container).textContent, /已开始下载.*\.md/);

    await act(async () => {
      t.mock.timers.tick(1999);
    });
    assert.ok(findButtonByText(container, "已开始下载"));

    await act(async () => {
      t.mock.timers.tick(1);
    });
    assert.equal(findButtonByText(container, "已开始下载"), undefined);
    assert.ok(findButtonByText(container, "下载 .md 文件"));
    assert.equal(findLiveStatus(container).textContent, "");

    // Print shows visible confirmation and clears immediately on option change
    await act(async () => {
      findButtonByText(container, "打印 / PDF").click();
    });
    await act(async () => {
      findButtonByText(container, "打印 / 导出 PDF").click();
    });
    assert.ok(findButtonByText(container, "已打开打印"));
    assert.equal(
      findLiveStatus(container).textContent,
      "已打开打印 / 导出 PDF 对话框",
    );

    // Changing language clears feedback and announcement immediately
    await act(async () => {
      findButtonByText(container, "仅英文").click();
    });
    assert.equal(findButtonByText(container, "已打开打印"), undefined);
    assert.ok(findButtonByText(container, "打印 / 导出 PDF"));
    assert.equal(findLiveStatus(container).textContent, "");
  });
});

test("ClassroomExportDialog resets options, inline errors, and feedback on classroom change, programmatic close, and defaultLanguage toggle", async () => {
  await withMountedDialog(async ({ act, container, render, setClipboardImpl }) => {
    const classA = makeClassroomData("cls-a", "Classroom A");
    const classB = makeClassroomData("cls-b", "Classroom B");

    await render({
      open: true,
      onOpenChange: () => {},
      data: classA,
      defaultLanguage: "bilingual",
      onDownload: () => {},
      onPrint: () => false,
    });

    // Mutate format, sections, language, timestamps, and trigger inline error
    await act(async () => {
      findButtonByText(container, "纯文本").click();
      findButtonByText(container, "仅中文").click();
    });
    const checkboxes = findAll(
      container,
      (n) => n.tagName === "INPUT" && n.type === "checkbox",
    );
    assert.equal(checkboxes.length, 3);
    await act(async () => {
      checkboxes[1].click(); // uncheck notes
    });
    const timestampSwitch = findAll(
      container,
      (n) => n.nodeType === 1 && n.getAttribute("role") === "switch",
    )[0];
    await act(async () => {
      timestampSwitch.click(); // disable timestamps
    });
    setClipboardImpl(async () => {
      throw new Error("denied");
    });
    await act(async () => {
      findButtonByText(container, "复制内容").click();
    });

    assert.equal(
      findButtonByText(container, "纯文本").getAttribute("aria-checked"),
      "true",
    );
    assert.equal(
      findButtonByText(container, "仅中文").getAttribute("aria-checked"),
      "true",
    );
    assert.equal(checkboxes[1].checked, false);
    assert.equal(timestampSwitch.getAttribute("aria-checked"), "false");
    assert.ok(findDialogErrorBanner(container));

    // 1. Switching directly to Classroom B resets all options and errors
    await render({
      open: true,
      onOpenChange: () => {},
      data: classB,
      defaultLanguage: "bilingual",
      onDownload: () => {},
      onPrint: () => true,
    });

    assert.equal(
      findButtonByText(container, "Markdown").getAttribute("aria-checked"),
      "true",
    );
    assert.equal(
      findButtonByText(container, "中英双语").getAttribute("aria-checked"),
      "true",
    );
    const checkboxesB = findAll(
      container,
      (n) => n.tagName === "INPUT" && n.type === "checkbox",
    );
    assert.deepEqual(
      checkboxesB.map((c) => c.checked),
      [true, true, true],
    );
    assert.equal(
      findAll(
        container,
        (n) => n.nodeType === 1 && n.getAttribute("role") === "switch",
      )[0].getAttribute("aria-checked"),
      "true",
    );
    assert.equal(findDialogErrorBanner(container), undefined);

    // 2. Mutate state + show download feedback, then programmatically close (open=false without onOpenChange)
    await act(async () => {
      findButtonByText(container, "JSON").click();
    });
    await act(async () => {
      findButtonByText(container, "下载 .json 文件").click();
    });
    assert.ok(findButtonByText(container, "已开始下载"));

    await render({
      open: false,
      onOpenChange: () => {},
      data: null,
      defaultLanguage: "en",
      onDownload: () => {},
      onPrint: () => true,
    });

    // Reopen with defaultLanguage="en" (simulating translation toggled off)
    await render({
      open: true,
      onOpenChange: () => {},
      data: classB,
      defaultLanguage: "en",
      onDownload: () => {},
      onPrint: () => true,
    });

    assert.equal(
      findButtonByText(container, "Markdown").getAttribute("aria-checked"),
      "true",
    );
    assert.equal(
      findButtonByText(container, "仅英文").getAttribute("aria-checked"),
      "true",
    );
    assert.equal(findButtonByText(container, "已开始下载"), undefined);
    assert.equal(findDialogErrorBanner(container), undefined);
  });
});

test("ClassroomExportDialog preserves keyboard arrow navigation on format and language radio groups", async () => {
  await withMountedDialog(async ({ act, container, fakeDoc, render }) => {
    await render({
      open: true,
      onOpenChange: () => {},
      data: makeClassroomData("cls-kbd", "Keyboard Nav"),
      defaultLanguage: "bilingual",
      onDownload: () => {},
      onPrint: () => true,
    });

    const mdChip = findButtonByText(container, "Markdown");
    const srtChip = findButtonByText(container, "SRT 字幕");
    await act(async () => {
      mdChip.keyDown("ArrowRight");
    });
    assert.equal(srtChip.getAttribute("aria-checked"), "true");
    assert.equal(fakeDoc.activeElement, srtChip);

    const htmlChip = findButtonByText(container, "打印 / PDF");
    await act(async () => {
      srtChip.keyDown("ArrowLeft");
    });
    assert.equal(mdChip.getAttribute("aria-checked"), "true");
    await act(async () => {
      mdChip.keyDown("ArrowUp");
    });
    assert.equal(htmlChip.getAttribute("aria-checked"), "true");
    assert.equal(fakeDoc.activeElement, htmlChip);

    const bilingualBtn = findButtonByText(container, "中英双语");
    const enBtn = findButtonByText(container, "仅英文");
    const zhBtn = findButtonByText(container, "仅中文");
    await act(async () => {
      bilingualBtn.keyDown("ArrowDown");
    });
    assert.equal(enBtn.getAttribute("aria-checked"), "true");
    assert.equal(fakeDoc.activeElement, enBtn);

    await act(async () => {
      enBtn.keyDown("ArrowRight");
    });
    assert.equal(zhBtn.getAttribute("aria-checked"), "true");
    assert.equal(fakeDoc.activeElement, zhBtn);
  });
});

test("Callers no longer wire ClassroomExportDialog errors to page-level RecoveryBanner state", async () => {
  const [livePage, recordsPage, recordDetailPage] = await Promise.all([
    readFile(new URL("../app/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/records/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/records/[id]/page.tsx", import.meta.url), "utf8"),
  ]);

  for (const [name, source] of [
    ["app/page.tsx", livePage],
    ["app/records/page.tsx", recordsPage],
    ["app/records/[id]/page.tsx", recordDetailPage],
  ]) {
    const match = source.match(/<ClassroomExportDialog[\s\S]*?\/>/);
    assert.ok(match, `Expected <ClassroomExportDialog /> in ${name}`);
    assert.doesNotMatch(
      match[0],
      /\bonError=/,
      `${name} should not wire ClassroomExportDialog onError to page-level banner`,
    );
  }

  // Keep isCompleteDurableBackupOptions tracking intact in app/page.tsx
  const liveExportBlock = livePage.match(/<ClassroomExportDialog[\s\S]*?\/>/)[0];
  assert.match(liveExportBlock, /isCompleteDurableBackupOptions/);
});
