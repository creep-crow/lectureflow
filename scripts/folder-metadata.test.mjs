import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const reactUrl = import.meta.resolve("react");
const lucideUrl = import.meta.resolve("lucide-react");

function asModule(code) {
  return (
    "data:text/javascript;base64," + Buffer.from(code, "utf8").toString("base64")
  );
}

async function compileTs(relativePath, replacements = []) {
  let source = await readFile(new URL(relativePath, import.meta.url), "utf8");
  source = source.replace(/^"use client";\s*/m, "");
  source = source.replaceAll('"react"', JSON.stringify(reactUrl));
  source = source.replaceAll('"lucide-react"', JSON.stringify(lucideUrl));
  for (const [pattern, replacement] of replacements) {
    source = source.replaceAll(pattern, replacement);
  }
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
      jsx: ts.JsxEmit.React,
    },
  }).outputText;
  const hasReactBinding = /\bimport\s+(?:\*\s+as\s+)?React\b/.test(compiled);
  const wrapped = hasReactBinding
    ? compiled
    : `import React from ${JSON.stringify(reactUrl)};\n${compiled}`;
  return asModule(wrapped);
}

const classroomTypesUrl = await compileTs("../lib/classroom-types.ts");
const navGuardUrl = await compileTs("../lib/navigation-guard.ts");

function createApiMockModule(handlerGlobalKey) {
  return asModule(`
    export class ApiError extends Error {
      constructor(status, message, code) {
        super(message);
        this.status = status;
        this.code = code;
      }
    }
    export function toRecoveryError(error, fallback = "操作未完成，请重试。") {
      if (error && typeof error === "object") {
        return {
          message: typeof error.message === "string" && error.message ? error.message : fallback,
          status: typeof error.status === "number" ? error.status : undefined,
          code: typeof error.code === "string" ? error.code : undefined,
        };
      }
      return { message: fallback };
    }
    export function isAuthRecoveryError(error) {
      return Boolean(error && error.status === 401);
    }
    export async function api(path, init) {
      return globalThis[${JSON.stringify(handlerGlobalKey)}](path, init);
    }
  `);
}

function createFakeDom() {
  const listeners = new Map();
  let docRef = null;
  class FakeNode {
    constructor(nodeType, nodeName) {
      this.nodeType = nodeType;
      this.nodeName = nodeName;
      this.parentNode = null;
      this.childNodes = [];
    }
    get ownerDocument() {
      return docRef;
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    get firstChild() {
      return this.childNodes[0] ?? null;
    }
    get lastChild() {
      return this.childNodes[this.childNodes.length - 1] ?? null;
    }
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? this.parentNode.childNodes[idx + 1] ?? null : null;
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
    get textContent() {
      return this.childNodes.map((c) => c.textContent).join("");
    }
    set textContent(v) {
      this.childNodes = v ? [new FakeText(String(v))] : [];
    }
  }
  class FakeText extends FakeNode {
    constructor(text) {
      super(3, "#text");
      this.nodeValue = String(text);
    }
    get textContent() {
      return this.nodeValue;
    }
    set textContent(v) {
      this.nodeValue = String(v);
    }
  }
  class FakeElement extends FakeNode {
    constructor(tagName) {
      super(1, tagName.toUpperCase());
      this.tagName = tagName.toUpperCase();
      this.attributes = new Map();
      this.style = {};
      this.listeners = new Map();
      this.disabled = false;
      this.value = "";
    }
    setAttribute(name, value) {
      this.attributes.set(name, String(value));
      if (name === "disabled") this.disabled = true;
    }
    removeAttribute(name) {
      this.attributes.delete(name);
      if (name === "disabled") this.disabled = false;
    }
    getAttribute(name) {
      return this.attributes.has(name) ? this.attributes.get(name) : null;
    }
    addEventListener(type, fn) {
      const set = this.listeners.get(type) ?? new Set();
      set.add(fn);
      this.listeners.set(type, set);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    dispatchEvent(event) {
      event.target = event.target ?? this;
      event.currentTarget = this;
      for (const fn of this.listeners.get(event.type) ?? []) fn(event);
      if (event.bubbles !== false && this.parentNode?.dispatchEvent) {
        this.parentNode.dispatchEvent(event);
      }
      return true;
    }
    focus() {}
    select() {}
  }
  const body = new FakeElement("body");
  const documentElement = new FakeElement("html");
  documentElement.appendChild(body);
  const doc = {
    nodeType: 9,
    documentElement,
    body,
    defaultView: null,
    createElement: (tag) => new FakeElement(tag),
    createElementNS: (_ns, tag) => new FakeElement(tag),
    createTextNode: (text) => new FakeText(text),
    createComment: () => new FakeText(""),
    addEventListener: (t, fn) => {
      const s = listeners.get(t) ?? new Set();
      s.add(fn);
      listeners.set(t, s);
    },
    removeEventListener: (t, fn) => listeners.get(t)?.delete(fn),
    activeElement: null,
  };
  docRef = doc;
  const win = {
    document: doc,
    navigator: { userAgent: "node" },
    HTMLElement: FakeElement,
    Element: FakeElement,
    Node: FakeNode,
    HTMLIFrameElement: FakeElement,
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  doc.defaultView = win;
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    HTMLIFrameElement: globalThis.HTMLIFrameElement,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  globalThis.window = win;
  globalThis.document = doc;
  globalThis.HTMLElement = FakeElement;
  globalThis.Element = FakeElement;
  globalThis.Node = FakeNode;
  globalThis.HTMLIFrameElement = FakeElement;
  globalThis.requestAnimationFrame = win.requestAnimationFrame;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  return {
    doc,
    restore() {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete globalThis[k];
        else globalThis[k] = v;
      }
    },
  };
}

function findElements(root, predicate, out = []) {
  if (root.nodeType === 1 && predicate(root)) out.push(root);
  for (const child of root.childNodes ?? []) findElements(child, predicate, out);
  return out;
}

test("useFolderCatalog keeps error state on /api/folders failure and unlocks after retry", async (t) => {
  const { doc, restore } = createFakeDom();
  const mockKey = "__folderCatalogApiMock";
  let calls = 0;
  let shouldFail = true;
  globalThis[mockKey] = async (path) => {
    assert.equal(path, "/api/folders");
    calls += 1;
    if (shouldFail) {
      const err = new Error("课程服务暂时不可用");
      err.status = 500;
      throw err;
    }
    return {
      folders: [
        {
          id: "folder-cs229",
          name: "CS229 机器学习",
          created_at: "2026-01-01T00:00:00.000Z",
          updated_at: "2026-01-01T00:00:00.000Z",
          classroom_count: 3,
        },
      ],
      unfiled_count: 2,
      available_tags: ["midterm", "week-3"],
    };
  };

  const apiMockUrl = createApiMockModule(mockKey);
  const hookUrl = await compileTs("../hooks/use-folder-catalog.ts", [
    ["@/lib/classroom-client", apiMockUrl],
    ["@/lib/classroom-types", classroomTypesUrl],
  ]);
  const { useFolderCatalog } = await import(hookUrl);
  const { act } = await import("react");
  const { createRoot } = await import("react-dom/client");

  let latestState = null;
  function Harness({ enabled }) {
    latestState = useFolderCatalog({ enabled });
    return null;
  }

  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const root = createRoot(container);
  t.after(() => {
    act(() => root.unmount());
    delete globalThis[mockKey];
    restore();
  });

  // Disabled initially -> idle, no fetch
  await act(async () => {
    root.render(React.createElement(Harness, { enabled: false }));
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 15));
  });
  assert.equal(calls, 0);
  assert.equal(latestState.status, "idle");
  assert.equal(latestState.ready, false);

  // Enable -> fails -> stays in error state (NEVER ready)
  await act(async () => {
    root.render(React.createElement(Harness, { enabled: true }));
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
  assert.equal(calls, 1);
  assert.equal(latestState.status, "error");
  assert.equal(latestState.ready, false);
  assert.equal(latestState.loading, false);
  assert.equal(latestState.error?.message, "课程服务暂时不可用");
  assert.equal(latestState.error?.status, 500);

  // Retry -> succeeds -> ready with folders & availableTags
  shouldFail = false;
  await act(async () => {
    latestState.retry();
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
  assert.equal(calls, 2);
  assert.equal(latestState.status, "ready");
  assert.equal(latestState.ready, true);
  assert.equal(latestState.error, null);
  assert.equal(latestState.folders.length, 1);
  assert.equal(latestState.folders[0].name, "CS229 机器学习");
  assert.equal(latestState.unfiledCount, 2);
  assert.deepEqual(latestState.availableTags, ["midterm", "week-3"]);
});

test("validateInlineTagAddition enforces limits and duplicates without corrupting saved tags", async () => {
  const mockKey = "__metaValidationApiMock";
  globalThis[mockKey] = async () => ({});
  const apiMockUrl = createApiMockModule(mockKey);
  const recoveryBannerUrl = await compileTs("../components/recovery-banner.tsx", [
    ["@/lib/classroom-client", apiMockUrl],
    ["@/lib/navigation-guard", navGuardUrl],
  ]);
  const popoverStubUrl = asModule(`
    export function Popover({ children }) { return children; }
    export function PopoverTrigger({ children }) { return children; }
    export function PopoverContent({ children }) { return children; }
  `);
  const controlsUrl = await compileTs(
    "../components/classroom-metadata-controls.tsx",
    [
      ["@/components/ui/popover", popoverStubUrl],
      ["@/components/recovery-banner", recoveryBannerUrl],
      ["@/lib/classroom-client", apiMockUrl],
      ["@/lib/classroom-types", classroomTypesUrl],
    ],
  );
  const { validateInlineTagAddition } = await import(controlsUrl);
  delete globalThis[mockKey];

  const saved = ["midterm", "week-3"];

  // Valid addition strips leading #
  const ok = validateInlineTagAddition(saved, "  #review  ");
  assert.equal(ok.error, null);
  assert.deepEqual(ok.addedTags, ["review"]);
  assert.deepEqual(ok.nextTags, ["midterm", "week-3", "review"]);

  // Duplicate case-insensitive rejected without mutating saved
  const dup = validateInlineTagAddition(saved, "MIDTERM");
  assert.ok(dup.error);
  assert.deepEqual(dup.nextTags, saved);

  // Overlength tag rejected without mutating saved
  const tooLong = validateInlineTagAddition(saved, "a".repeat(40));
  assert.ok(tooLong.error?.includes("32"));
  assert.deepEqual(tooLong.nextTags, saved);

  // Exceeding MAX_CLASSROOM_TAGS_COUNT (12) rejected without mutating saved
  const full = Array.from({ length: 12 }, (_, i) => `tag-${i + 1}`);
  const overflow = validateInlineTagAddition(full, "tag-13");
  assert.ok(overflow.error?.includes("12"));
  assert.deepEqual(overflow.nextTags, full);
});

test("ClassroomMetadataControls renders folder pill, removable tags, folder error banner, and handles 409 refresh-and-retry", async (t) => {
  const { doc, restore } = createFakeDom();
  const mockKey = "__metaControlsApiMock";
  const requests = [];
  let putAttempt = 0;
  globalThis[mockKey] = async (path, init) => {
    requests.push({ path, method: init?.method ?? "GET", body: init?.body });
    if (init?.method === "PUT") {
      putAttempt += 1;
      if (putAttempt === 1) {
        const err = new Error("课堂已在其他窗口更新，请刷新后重试。");
        err.status = 409;
        throw err;
      }
      const parsed = JSON.parse(init.body);
      return {
        id: "cls-1",
        title: parsed.title,
        created_at: "2026-12-29T10:00:00.000Z",
        notes: "",
        folder_id: "folder-1",
        folder_name: "CS229 机器学习",
        tags: parsed.tags ?? ["midterm"],
        revision: parsed.revision + 1,
      };
    }
    if (path === "/api/classrooms/cls-1?segments=0") {
      return {
        classroom: {
          id: "cls-1",
          title: "机器学习 · 第三讲（已同步）",
          created_at: "2026-12-29T10:00:00.000Z",
          notes: "",
          folder_id: "folder-1",
          folder_name: "CS229 机器学习",
          tags: ["midterm", "week-3"],
          revision: 5,
        },
        segments: [],
        analyses: [],
        nextCursor: null,
      };
    }
    throw new Error(`Unexpected request: ${path}`);
  };

  const apiMockUrl = createApiMockModule(mockKey);
  const recoveryBannerUrl = await compileTs("../components/recovery-banner.tsx", [
    ["@/lib/classroom-client", apiMockUrl],
    ["@/lib/navigation-guard", navGuardUrl],
  ]);
  const popoverStubUrl = asModule(`
    export function Popover({ children }) { return children; }
    export function PopoverTrigger({ children }) { return children; }
    export function PopoverContent({ children }) { return null; }
  `);
  const controlsUrl = await compileTs(
    "../components/classroom-metadata-controls.tsx",
    [
      ["@/components/ui/popover", popoverStubUrl],
      ["@/components/recovery-banner", recoveryBannerUrl],
      ["@/lib/classroom-client", apiMockUrl],
      ["@/lib/classroom-types", classroomTypesUrl],
    ],
  );
  const { ClassroomMetadataControls } = await import(controlsUrl);

  // 1. Static markup check when foldersError is present: locked folder trigger + error banner + tags still visible
  const errorHtml = renderToStaticMarkup(
    React.createElement(ClassroomMetadataControls, {
      classroom: {
        id: "cls-1",
        title: "机器学习 · 第三讲",
        revision: 2,
        folder_id: "folder-1",
        folder_name: "CS229 机器学习",
        tags: ["midterm", "week-3"],
      },
      folders: [],
      availableTags: [],
      foldersLoading: false,
      foldersReady: false,
      foldersError: { message: "加载课程文件夹失败，请重试。", status: 500 },
      onRetryFolders: () => {},
      onUpdated: () => {},
    }),
  );
  assert.ok(errorHtml.includes("CS229 机器学习"));
  assert.ok(errorHtml.includes("#midterm"));
  assert.ok(errorHtml.includes("#week-3"));
  assert.ok(errorHtml.includes("加载课程文件夹失败，请重试。"));
  assert.ok(errorHtml.includes("重试"));

  // 2. Interactive check: removing a tag hits 409, surfaces "刷新并重试", and retrying refreshes & persists without folder_id
  const { act } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const updatedSnapshots = [];

  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const root = createRoot(container);
  t.after(() => {
    act(() => root.unmount());
    delete globalThis[mockKey];
    restore();
  });

  await act(async () => {
    root.render(
      React.createElement(ClassroomMetadataControls, {
        classroom: {
          id: "cls-1",
          title: "机器学习 · 第三讲",
          revision: 2,
          folder_id: "folder-1",
          folder_name: "CS229 机器学习",
          tags: ["midterm", "week-3"],
        },
        folders: [],
        availableTags: ["review"],
        foldersLoading: false,
        foldersReady: false,
        foldersError: null,
        onRetryFolders: () => {},
        onBeforeUpdate: async () => 2,
        onUpdated: (updated) => updatedSnapshots.push(updated),
      }),
    );
  });

  const removeBtn = findElements(
    container,
    (el) => el.tagName === "BUTTON" && el.getAttribute("aria-label") === "移除标签 week-3",
  )[0];
  assert.ok(removeBtn, "Expected remove button for tag week-3");

  // Trigger remove -> first PUT returns 409
  await act(async () => {
    removeBtn.dispatchEvent({ type: "click", bubbles: true });
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });

  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, "PUT");
  const firstPayload = JSON.parse(requests[0].body);
  assert.deepEqual(firstPayload, {
    title: "机器学习 · 第三讲",
    revision: 2,
    tags: ["midterm"],
  });
  assert.equal("folder_id" in firstPayload, false, "Tag update must omit folder_id");

  const retryBtn = findElements(
    container,
    (el) => el.tagName === "BUTTON" && el.textContent === "刷新并重试",
  )[0];
  assert.ok(retryBtn, "Expected 刷新并重试 button after 409 conflict");

  // Click refresh-and-retry -> GET ?segments=0 -> PUT with revision 5
  await act(async () => {
    retryBtn.dispatchEvent({ type: "click", bubbles: true });
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });

  assert.equal(requests.length, 3);
  assert.equal(requests[1].path, "/api/classrooms/cls-1?segments=0");
  assert.equal(requests[2].method, "PUT");
  const retryPayload = JSON.parse(requests[2].body);
  assert.equal(retryPayload.revision, 5);
  assert.equal(retryPayload.title, "机器学习 · 第三讲（已同步）");
  assert.deepEqual(retryPayload.tags, ["midterm"]);
  assert.equal("folder_id" in retryPayload, false);
  assert.equal(updatedSnapshots.length, 2);
  assert.equal(updatedSnapshots[1].revision, 6);
});

test("records, live, and detail pages wire useFolderCatalog without silent failure swallowing", async () => {
  const [recordsSrc, liveSrc, detailSrc] = await Promise.all([
    readFile(new URL("../app/records/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/records/[id]/page.tsx", import.meta.url), "utf8"),
  ]);

  assert.ok(
    recordsSrc.includes("useFolderCatalog("),
    "app/records/page.tsx must use useFolderCatalog",
  );
  assert.ok(
    recordsSrc.includes("if (foldersReady)") &&
      recordsSrc.includes("payload.folder_id = editFolderId || null"),
    "app/records/page.tsx must omit folder_id from edit payload until foldersReady is true",
  );
  assert.ok(
    recordsSrc.includes("records-folder-error-banner"),
    "app/records/page.tsx must render RecoveryBanner in the records folder bar on folder errors",
  );

  assert.ok(
    liveSrc.includes("useFolderCatalog({ enabled: newOpen })"),
    "app/page.tsx must use useFolderCatalog when new-classroom dialog opens",
  );
  assert.ok(
    liveSrc.includes("folderCatalog.error") &&
      liveSrc.includes("onRetry={folderCatalog.retry}"),
    "app/page.tsx must show inline RecoveryBanner with retry in the new-classroom dialog",
  );

  assert.ok(
    detailSrc.includes("useFolderCatalog(") &&
      detailSrc.includes("<ClassroomMetadataControls"),
    "app/records/[id]/page.tsx must wire useFolderCatalog and ClassroomMetadataControls",
  );
});
