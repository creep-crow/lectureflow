import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const asModule = (code) =>
  "data:text/javascript;base64," + Buffer.from(code).toString("base64");

async function compileTsModule(relativePath) {
  const source = await readFile(new URL(relativePath, import.meta.url), "utf8");
  return ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
    },
  }).outputText;
}

async function loadTsModule(relativePath, replacements = {}) {
  let compiled = await compileTsModule(relativePath);
  for (const [from, to] of Object.entries(replacements)) {
    compiled = compiled.replace(from, to);
  }
  return await import(asModule(compiled));
}

const micUrl = asModule(await compileTsModule("../lib/mic-capture.ts"));
const providerUsageUrl = asModule(
  await compileTsModule("../lib/provider-usage.ts"),
);
const semanticTranslationUrl = asModule(
  await compileTsModule("../lib/semantic-translation.ts"),
);
const abortableSleepUrl = asModule(
  await compileTsModule("../lib/abortable-sleep.ts"),
);
const retryAfterUrl = asModule(await compileTsModule("../lib/retry-after.ts"));
const micImport = {
  'from "./mic-capture"': "from " + JSON.stringify(micUrl),
};
const liveImports = {
  ...micImport,
  'from "./provider-usage"': "from " + JSON.stringify(providerUsageUrl),
  'from "./semantic-translation"':
    "from " + JSON.stringify(semanticTranslationUrl),
};
const classroomTypesUrl = asModule(
  await compileTsModule("../lib/classroom-types.ts"),
);
const chunksImports = {
  ...micImport,
  'from "./abortable-sleep"': "from " + JSON.stringify(abortableSleepUrl),
  'from "./classroom-types"': "from " + JSON.stringify(classroomTypesUrl),
  'from "./retry-after"': "from " + JSON.stringify(retryAfterUrl),
};

const { BOTTOM_FOLLOW_THRESHOLD, isNearBottom, resolveFollowOnScroll } =
  await loadTsModule("../lib/transcript-scroll.ts");
const { GeminiLive } = await loadTsModule("../lib/gemini-live.ts", liveImports);
const { GeminiChunks } = await loadTsModule(
  "../lib/gemini-chunks.ts",
  chunksImports,
);

test("isNearBottom pauses follow above threshold and resumes at bottom", () => {
  assert.equal(BOTTOM_FOLLOW_THRESHOLD, 32);
  // Non-overflowing container is always near bottom
  assert.equal(
    isNearBottom({ scrollTop: 0, scrollHeight: 300, clientHeight: 500 }),
    true,
  );
  // Exactly at bottom
  assert.equal(
    isNearBottom({ scrollTop: 600, scrollHeight: 1100, clientHeight: 500 }),
    true,
  );
  // Within 32px tolerance
  assert.equal(
    isNearBottom({ scrollTop: 568, scrollHeight: 1100, clientHeight: 500 }),
    true,
  );
  // Scrolled up past 32px tolerance -> pause follow
  assert.equal(
    isNearBottom({ scrollTop: 567, scrollHeight: 1100, clientHeight: 500 }),
    false,
  );
  // Scrolled far up to top
  assert.equal(
    isNearBottom({ scrollTop: 0, scrollHeight: 1100, clientHeight: 500 }),
    false,
  );
});

test("resolveFollowOnScroll ignores layout shifts when toggling assistant panel while scrolled away from bottom", () => {
  const scrolledUp = { scrollTop: 120, scrollHeight: 1100, clientHeight: 480 };

  // 1. Toggling assistant panel triggers layout shift guard: shrinking scrollHeight
  //    or growing clientHeight into the 32px bottom zone must NOT re-enable follow.
  assert.deepEqual(
    resolveFollowOnScroll({
      currentFollow: false,
      metrics: { scrollTop: 120, scrollHeight: 610, clientHeight: 480 },
      previousMetrics: scrolledUp,
      ignoreLayoutShift: true,
    }),
    { nextFollow: false, ignored: true },
  );

  // 2. Even without explicit guard flag, viewport height / content height change
  //    that clamps scrollTop downward or leaves scrollTop unchanged must NOT re-enable follow.
  assert.deepEqual(
    resolveFollowOnScroll({
      currentFollow: false,
      metrics: { scrollTop: 100, scrollHeight: 700, clientHeight: 600 },
      previousMetrics: scrolledUp,
      ignoreLayoutShift: false,
    }),
    { nextFollow: false, ignored: true },
  );

  // 3. Genuine user scroll downward to the bottom (scrollTop increased) DOES resume follow.
  assert.deepEqual(
    resolveFollowOnScroll({
      currentFollow: false,
      metrics: { scrollTop: 610, scrollHeight: 1100, clientHeight: 480 },
      previousMetrics: scrolledUp,
      ignoreLayoutShift: false,
    }),
    { nextFollow: true, ignored: false },
  );

  // 4. Layout shift while already following preserves follow=true.
  assert.deepEqual(
    resolveFollowOnScroll({
      currentFollow: true,
      metrics: { scrollTop: 400, scrollHeight: 1100, clientHeight: 480 },
      previousMetrics: { scrollTop: 620, scrollHeight: 1100, clientHeight: 480 },
      ignoreLayoutShift: true,
    }),
    { nextFollow: true, ignored: true },
  );
});

test("GeminiLive.cleanup cancels an in-flight WebSocket connection immediately and releases tracks", async () => {
  const origNavigator = globalThis.navigator;
  const origAudioContext = globalThis.AudioContext;
  const origAudioWorkletNode = globalThis.AudioWorkletNode;
  const origWebSocket = globalThis.WebSocket;

  let getUserMediaCalls = 0;
  let socketClosed = false;
  const states = [];
  const errors = [];

  class FakeAudioContext {
    constructor() {
      this.state = "running";
      this.destination = {};
      this.audioWorklet = { addModule: async () => {} };
    }
    createMediaStreamSource() {
      return { connect() {} };
    }
    createGain() {
      return { gain: { value: 0 }, connect() {} };
    }
    async resume() {}
    async close() {
      this.state = "closed";
    }
  }
  class FakeAudioWorkletNode {
    constructor() {
      this.port = { onmessage: null, postMessage() {} };
    }
    connect() {}
    disconnect() {}
  }
  class HungWebSocket {
    static OPEN = 1;
    constructor() {
      this.readyState = 0;
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      this.onclose = null;
    }
    send() {}
    close() {
      socketClosed = true;
    }
  }

  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: async () => {
          getUserMediaCalls++;
          return {
            getTracks: () => [{ onended: null, stop() {} }],
            getAudioTracks: () => [{ onended: null, stop() {} }],
          };
        },
      },
    },
  });
  globalThis.AudioContext = FakeAudioContext;
  globalThis.AudioWorkletNode = FakeAudioWorkletNode;
  globalThis.WebSocket = HungWebSocket;

  try {
    const live = new GeminiLive({
      token: async () => ({
        token: "test-token",
        model: "gemini-live",
        config: {},
      }),
      onFinal: () => {},
      onInterim: () => {},
      onState: (s) => states.push(s),
      onLevel: () => {},
      onError: (e) => errors.push(e),
    });

    const startedAt = Date.now();
    const startPromise = live.start();

    // Wait a tick for WebSocket to be created and hung waiting for setupComplete
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(states, ["connecting"]);

    await live.cleanup();

    await assert.rejects(startPromise, /连接已取消/);
    const elapsedMs = Date.now() - startedAt;
    assert.ok(
      elapsedMs < 2000,
      `Expected immediate cancellation, took ${elapsedMs}ms`,
    );
    assert.equal(getUserMediaCalls, 0);
    assert.equal(socketClosed, true);
    assert.equal(states.at(-1), "stopped");
    assert.deepEqual(errors, []);
  } finally {
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: origNavigator,
    });
    globalThis.AudioContext = origAudioContext;
    globalThis.AudioWorkletNode = origAudioWorkletNode;
    globalThis.WebSocket = origWebSocket;
  }
});

test("GeminiChunks.cleanup cancels during startup without transitioning to live", async () => {
  const origNavigator = globalThis.navigator;
  const origAudioContext = globalThis.AudioContext;
  const origAudioWorkletNode = globalThis.AudioWorkletNode;

  let trackStopped = false;
  let resolveResume;
  const states = [];

  class SlowResumeAudioContext {
    constructor() {
      this.state = "suspended";
      this.destination = {};
      this.audioWorklet = { addModule: async () => {} };
    }
    createMediaStreamSource() {
      return { connect() {} };
    }
    createGain() {
      return { gain: { value: 0 }, connect() {} };
    }
    resume() {
      return new Promise((resolve) => {
        resolveResume = resolve;
      });
    }
    async close() {
      this.state = "closed";
    }
  }
  class FakeAudioWorkletNode {
    constructor() {
      this.port = { onmessage: null, postMessage() {} };
    }
    connect() {}
    disconnect() {}
  }

  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: async () => ({
          getTracks: () => [
            {
              onended: null,
              stop() {
                trackStopped = true;
              },
            },
          ],
          getAudioTracks: () => [
            {
              onended: null,
              stop() {
                trackStopped = true;
              },
            },
          ],
        }),
      },
    },
  });
  globalThis.AudioContext = SlowResumeAudioContext;
  globalThis.AudioWorkletNode = FakeAudioWorkletNode;

  try {
    const chunks = new GeminiChunks({
      transcribe: async () => "",
      onFinal: () => {},
      onInterim: () => {},
      onState: (s) => states.push(s),
      onLevel: () => {},
      onError: () => {},
    });

    const startPromise = chunks.start();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(states, ["connecting"]);

    await chunks.cleanup();
    resolveResume();
    await startPromise;

    assert.equal(trackStopped, true);
    assert.ok(!states.includes("live"));
    assert.equal(states.at(-1), "stopped");
  } finally {
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: origNavigator,
    });
    globalThis.AudioContext = origAudioContext;
    globalThis.AudioWorkletNode = origAudioWorkletNode;
  }
});

test("Source wiring preserves smart scroll, viewport-adaptive layout, collapsible assistant, and non-blocking controls", async () => {
  const [pageSource, cssSource, hookSource] = await Promise.all([
    readFile(new URL("../app/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/globals.css", import.meta.url), "utf8"),
    readFile(new URL("../hooks/use-classroom.ts", import.meta.url), "utf8"),
  ]);

  // Smart scroll, layout-shift guard & floating jump-to-latest
  assert.match(pageSource, /onScroll=\{handleTranscriptScroll\}/);
  assert.match(pageSource, /resolveFollowOnScroll\(/);
  assert.match(pageSource, /onClick=\{toggleAssistantPanel\}/);
  assert.match(pageSource, /className="jump-latest-btn"/);
  assert.doesNotMatch(pageSource, /className="follow-btn"/);
  assert.doesNotMatch(cssSource, /\.follow-btn\s*\{/);

  // Reuses shared AppShell, bilingual TranscriptList, and independent RecordingTimer
  assert.match(pageSource, /<AppShell[\s\S]*className="workspace-shell"/);
  assert.match(pageSource, /<TranscriptList/);
  assert.match(pageSource, /<RecordingTimer/);

  // Compact header, no tip-card, collapsible assistant
  assert.doesNotMatch(pageSource, /className="tip-card"/);
  assert.doesNotMatch(cssSource, /\.tip-card\s*\{/);
  assert.match(pageSource, /aria-expanded=\{!assistantCollapsed\}/);
  assert.match(pageSource, /aria-controls="assistant-panel"/);
  assert.match(cssSource, /\.work-grid\.assistant-collapsed/);

  // No fixed transcript heights
  assert.doesNotMatch(cssSource, /height:\s*380px/);
  assert.doesNotMatch(cssSource, /max-height:\s*600px/);
  assert.doesNotMatch(cssSource, /height:\s*465px/);
  assert.match(cssSource, /\.workspace-shell\s*\{/);

  // Non-blocking cancel during connecting & resume during translationPending
  assert.match(hookSource, /async function cancelConnect\(\)/);
  assert.match(pageSource, /c\.status === "connecting"/);
  assert.match(pageSource, /c\.cancelConnect\(\)/);
  assert.match(pageSource, /className="record-status-hint"/);
  assert.match(pageSource, /canResumeDuringTranslation/);
  assert.match(hookSource, /beforeunload/);
});

test("All flushNotes failure guards expand a collapsed assistant panel onto the Notes tab with layout-shift protection", async () => {
  const pageSource = await readFile(
    new URL("../app/page.tsx", import.meta.url),
    "utf8",
  );

  // Shared layout-shift guard and revealNotesPanel helper
  const revealMatch = pageSource.match(
    /function revealNotesPanel\(\)\s*\{([\s\S]*?)\n  \}/,
  );
  assert.ok(revealMatch, "Expected revealNotesPanel() helper in app/page.tsx");
  const revealBody = revealMatch[1];
  assert.match(
    revealBody,
    /assistantCollapsedRef\.current/,
    "revealNotesPanel() should check whether assistant panel is collapsed",
  );
  assert.match(
    revealBody,
    /startLayoutShiftGuard\(\)/,
    "revealNotesPanel() should guard transcript scroll via layoutShiftGuard when expanding",
  );
  assert.match(
    revealBody,
    /setAssistantCollapsed\(false\)/,
    "revealNotesPanel() should expand #assistant-panel",
  );
  assert.match(
    revealBody,
    /setActiveTab\("notes"\)/,
    "revealNotesPanel() should select the Notes tab",
  );

  // Every one of the five flushNotes() failure guards must call revealNotesPanel()
  const guardNames = [
    "create",
    "beforeNavigate",
    "openRecords",
    "switchClassroom",
    "enterDemo",
  ];
  for (const name of guardNames) {
    const fnMatch = pageSource.match(
      new RegExp(
        `(?:async\\s+)?function ${name}\\([^)]*\\)(?:\\s*:\\s*[^\\{]+)?\\s*\\{([\\s\\S]*?)\\n  \\}`,
      ),
    );
    assert.ok(fnMatch, `Expected ${name}() in app/page.tsx`);
    const body = fnMatch[1];
    assert.match(
      body,
      /c\.flushNotes\(\)/,
      `${name}() should guard with c.flushNotes()`,
    );
    assert.match(
      body,
      /revealNotesPanel\(\)/,
      `${name}() must call revealNotesPanel() on flushNotes() failure`,
    );
    assert.doesNotMatch(
      body,
      /setActiveTab\("notes"\)/,
      `${name}() must not call setActiveTab("notes") directly without expanding the panel`,
    );
  }

  // create() reveals #assistant-panel before closing the New Classroom dialog and preserves title on failure
  const createBody = pageSource.match(
    /async function create\(\)\s*\{([\s\S]*?)\n  \}/,
  )?.[1];
  assert.ok(createBody);
  const failureBlock = createBody.match(
    /if\s*\(!\(await c\.flushNotes\(\)\)\)\s*\{([\s\S]*?)\}/,
  )?.[1];
  assert.ok(failureBlock, "Expected flushNotes() failure block in create()");
  const revealIdx = failureBlock.indexOf("revealNotesPanel()");
  const closeIdx = failureBlock.indexOf("setNewOpen(false)");
  assert.ok(
    revealIdx !== -1 && (closeIdx === -1 || revealIdx < closeIdx),
    "create() should reveal #assistant-panel before closing the dialog",
  );
  assert.doesNotMatch(
    failureBlock,
    /setTitle\(""\)/,
    "create() must preserve typed title when flushNotes() fails",
  );

  // Collapsed assistant toggle button reflects notesSaveState === "error" and notesConflict in addition to dirty
  const toggleBtn = pageSource.match(
    /className="outline-btn assistant-toggle-btn"[\s\S]*?<\/button>/,
  )?.[0];
  assert.ok(toggleBtn, "Expected assistant toggle button in app/page.tsx");
  assert.match(toggleBtn, /c\.dirty/);
  assert.match(toggleBtn, /c\.notesSaveState === "error"/);
  assert.match(toggleBtn, /c\.notesConflict/);
});
