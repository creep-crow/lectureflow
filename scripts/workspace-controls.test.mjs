import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";

async function loadTsModule(relativePath) {
  const source = await readFile(new URL(relativePath, import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
    },
  }).outputText;
  return await import(
    "data:text/javascript;base64," + Buffer.from(compiled).toString("base64")
  );
}

const { BOTTOM_FOLLOW_THRESHOLD, isNearBottom } = await loadTsModule(
  "../lib/transcript-scroll.ts",
);
const { GeminiLive } = await loadTsModule("../lib/gemini-live.ts");
const { GeminiChunks } = await loadTsModule("../lib/gemini-chunks.ts");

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

test("GeminiLive.cleanup cancels an in-flight WebSocket connection immediately and releases tracks", async () => {
  const origNavigator = globalThis.navigator;
  const origAudioContext = globalThis.AudioContext;
  const origAudioWorkletNode = globalThis.AudioWorkletNode;
  const origWebSocket = globalThis.WebSocket;

  let trackStopped = false;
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
    assert.equal(trackStopped, true);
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

  // Smart scroll & floating jump-to-latest
  assert.match(pageSource, /onScroll=\{handleTranscriptScroll\}/);
  assert.match(pageSource, /className="jump-latest-btn"/);
  assert.doesNotMatch(pageSource, /className="follow-btn"/);
  assert.doesNotMatch(cssSource, /\.follow-btn\s*\{/);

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
