#!/usr/bin/env node
/**
 * Playwright Browser Soak Profile for LectureFlow.
 *
 * Drives a real Chromium page against a local LectureFlow build with mocked
 * Gemini Live WebSocket and API routes to record real AudioContext state,
 * DOM node counts, and performance.memory JS heap samples over an accelerated
 * multi-hour lecture stream.
 *
 * Playwright is intentionally kept optional and isolated from `npm test`.
 * See docs/ENDURANCE.md for prerequisites and usage.
 */

import { writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

function parseArgs(argv) {
  const opts = {
    url: "http://127.0.0.1:5173",
    segments: 2000,
    intervalMs: 8,
    goAwayEvery: 67,
    sampleEvery: 200,
    out: "soak-browser-report.json",
    screenshot: "",
    executablePath: process.env.CHROME_EXECUTABLE_PATH || "",
    playwrightModule: process.env.PLAYWRIGHT_MODULE || "",
    maxHeapDeltaMb: 256,
    maxDomNodes: 60_000,
    headed: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => argv[++i];
    if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--url") opts.url = next();
    else if (arg === "--segments") opts.segments = Number(next());
    else if (arg === "--interval-ms") opts.intervalMs = Number(next());
    else if (arg === "--goaway-every") opts.goAwayEvery = Number(next());
    else if (arg === "--sample-every") opts.sampleEvery = Number(next());
    else if (arg === "--out") opts.out = next();
    else if (arg === "--screenshot") opts.screenshot = next();
    else if (arg === "--executable-path") opts.executablePath = next();
    else if (arg === "--playwright-module") opts.playwrightModule = next();
    else if (arg === "--max-heap-delta-mb") opts.maxHeapDeltaMb = Number(next());
    else if (arg === "--max-dom-nodes") opts.maxDomNodes = Number(next());
    else if (arg === "--headed") opts.headed = true;
    else {
      throw new Error(`Unknown option: ${arg} (use --help for usage)`);
    }
  }
  return opts;
}

function printHelp() {
  console.log(`LectureFlow Playwright Browser Soak Profile

Usage:
  node scripts/soak-browser.mjs [options]

Options:
  --url <url>                 Local LectureFlow URL (default: http://127.0.0.1:5173)
  --segments <n>              Total synthetic utterances to stream (default: 2000)
  --interval-ms <ms>          Delay between utterances in ms (default: 8)
  --goaway-every <n>          Inject Gemini goAway reconnect every N segments (default: 67)
  --sample-every <n>          Sample AudioContext/DOM/heap every N segments (default: 200)
  --out <path>                Output JSON report path (default: soak-browser-report.json)
  --screenshot <path>         Optional PNG screenshot captured before stop
  --executable-path <path>    Optional Chromium/Chrome binary path
  --playwright-module <path>  Optional Playwright package name or module path
  --max-heap-delta-mb <n>     JS heap delta budget in MiB (default: 256)
  --max-dom-nodes <n>         DOM node ceiling (default: 60000)
  --headed                    Run Chromium in headed mode
  -h, --help                  Show this help message
`);
}

async function loadPlaywright(explicitSpecifier) {
  const candidates = explicitSpecifier
    ? [explicitSpecifier]
    : ["playwright", "playwright-core"];

  for (const candidate of candidates) {
    try {
      const specifier =
        candidate.startsWith("/") || candidate.startsWith(".")
          ? pathToFileURL(path.resolve(candidate)).href
          : candidate;
      const mod = await import(specifier);
      const pw = mod.default ?? mod;
      if (pw?.chromium) return pw;
    } catch {
      // Try next candidate
    }
  }

  throw new Error(
    "Playwright is not installed. Install it optionally for release soak runs without modifying package.json:\n" +
      "  npm install --no-save playwright-core\n" +
      "or set PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs (see docs/ENDURANCE.md).",
  );
}

async function run() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const playwright = await loadPlaywright(opts.playwrightModule);
  const launchArgs = [
    "--no-sandbox",
    "--enable-precise-memory-info",
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
    "--autoplay-policy=no-user-gesture-required",
    "--js-flags=--expose-gc",
  ];

  const launchOptions = {
    headless: !opts.headed,
    args: launchArgs,
  };
  if (opts.executablePath) {
    launchOptions.executablePath = opts.executablePath;
  }

  const browser = await playwright.chromium.launch(launchOptions);
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    permissions: ["microphone"],
  });
  const page = await context.newPage();

  // Track API counters in Node
  const apiStats = {
    tokenRequests: 0,
    draftTranslations: 0,
    refinementRequests: 0,
    segmentSaves: 0,
    classroomId: "soak-classroom-1",
    savedSegmentIds: new Set(),
  };

  // Mock LectureFlow backend API routes for deterministic offline soak
  await page.route("**/api/config", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ gemini: true, deepseek: true }),
    });
  });

  await page.route("**/api/gemini/token", async (route) => {
    apiStats.tokenRequests++;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        token: `soak-token-${apiStats.tokenRequests}`,
        model: "gemini-3.5-transcribe-live",
        config: {},
      }),
    });
  });

  await page.route("**/api/translate", async (route) => {
    apiStats.draftTranslations++;
    const body = route.request().postDataJSON?.() ?? {};
    const text = typeof body.text === "string" ? body.text : "";
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        translation: `中文初译：${text.slice(0, 64)}`,
      }),
    });
  });

  await page.route("**/api/translate/segments", async (route) => {
    apiStats.refinementRequests++;
    const body = route.request().postDataJSON?.() ?? {};
    const fragments = Array.isArray(body.fragments) ? body.fragments : [];
    const groups = [];
    for (let i = 0; i < fragments.length; ) {
      if (i + 1 < fragments.length) {
        groups.push({
          ids: [fragments[i].id, fragments[i + 1].id],
          translation: `润色合并译文(${fragments[i].id}+${fragments[i + 1].id})`,
        });
        i += 2;
      } else {
        groups.push({
          ids: [fragments[i].id],
          translation: `润色译文(${fragments[i].id})`,
        });
        i += 1;
      }
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ groups }),
    });
  });

  await page.route("**/api/classrooms**", async (route) => {
    const req = route.request();
    const method = req.method();
    const url = new URL(req.url());
    const pathname = url.pathname;

    if (pathname === "/api/classrooms" && method === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ classrooms: [] }),
      });
      return;
    }

    if (pathname === "/api/classrooms" && method === "POST") {
      const body = req.postDataJSON?.() ?? {};
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({
          id: apiStats.classroomId,
          title: body.title || "Soak Lecture",
          created_at: new Date().toISOString(),
          notes: "",
          revision: 0,
        }),
      });
      return;
    }

    if (pathname.endsWith("/segments") && method === "POST") {
      apiStats.segmentSaves++;
      const body = req.postDataJSON?.() ?? {};
      const rows = Array.isArray(body.segments) ? body.segments : [];
      for (const row of rows) {
        if (row?.id) apiStats.savedSegmentIds.add(row.id);
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ saved: rows.length }),
      });
      return;
    }

    if (pathname.endsWith("/refine") && method === "POST") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ refined: true }),
      });
      return;
    }

    if (method === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          unchanged: true,
          classroom: {
            id: apiStats.classroomId,
            title: "Soak Lecture",
            created_at: new Date().toISOString(),
            notes: "",
            revision: 0,
          },
          segments: [],
          analyses: [],
          nextCursor: null,
        }),
      });
      return;
    }

    await route.continue();
  });

  // Instrument real AudioContext + mock Gemini Live WebSocket in the page
  await page.addInitScript(() => {
    window.localStorage.setItem(
      "lectureflow.connections.v1",
      JSON.stringify({
        version: 1,
        settings: {
          geminiKey: "soak-mock-gemini-key",
          deepseekKey: "soak-mock-translation-key",
          translationKeys: [],
          translationProtocol: "deepseek",
          translationUrl: "https://api.deepseek.com",
          translationModel: "deepseek-flash",
          translationConcurrency: 4,
          translationStream: false,
          translationThinking: false,
          translationThinkingControl: false,
          mode: "live",
          liveModel: "gemini-3.5-transcribe-live",
          chunkModel: "gemini-2.5-flash",
          deviceId: "",
        },
      }),
    );

    const metrics = {
      audioContextsCreated: 0,
      audioContextsClosed: 0,
      audioResumeCalls: 0,
      audioStateTransitions: [],
      activeAudioContexts: [],
      socketsCreated: 0,
      goAwayInjected: 0,
      audioFramesSent: 0,
      utterancesEmitted: 0,
    };
    window.__SOAK_METRICS__ = metrics;

    // Wrap real Chromium AudioContext without replacing Web Audio processing
    const NativeAudioContext = window.AudioContext;
    if (NativeAudioContext) {
      class TrackedAudioContext extends NativeAudioContext {
        constructor(...args) {
          super(...args);
          metrics.audioContextsCreated++;
          metrics.activeAudioContexts.push(this);
          metrics.audioStateTransitions.push({
            at: Date.now(),
            state: this.state,
          });
          this.addEventListener("statechange", () => {
            metrics.audioStateTransitions.push({
              at: Date.now(),
              state: this.state,
            });
            if (this.state === "closed") {
              metrics.audioContextsClosed++;
            }
          });
        }
        async resume() {
          metrics.audioResumeCalls++;
          return super.resume();
        }
      }
      window.AudioContext = TrackedAudioContext;
    }

    // Intercept Gemini Live WebSocket while leaving other WebSockets untouched
    const NativeWebSocket = window.WebSocket;
    let activeSocket = null;

    class MockGeminiWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;

      constructor(url) {
        if (!String(url).includes("generativelanguage.googleapis.com")) {
          return new NativeWebSocket(url);
        }
        this.url = String(url);
        this.readyState = MockGeminiWebSocket.OPEN;
        this.onopen = null;
        this.onmessage = null;
        this.onerror = null;
        this.onclose = null;
        metrics.socketsCreated++;
        activeSocket = this; // eslint-disable-line @typescript-eslint/no-this-alias -- Track active mock WebSocket instance.

        queueMicrotask(() => {
          if (this.readyState !== MockGeminiWebSocket.OPEN) return;
          this.onopen?.(new Event("open"));
          this._deliver({ setupComplete: {} });
        });
      }
      send(payload) {
        if (typeof payload === "string" && payload.includes("realtimeInput")) {
          metrics.audioFramesSent++;
        }
      }
      _deliver(obj) {
        if (this.readyState !== MockGeminiWebSocket.OPEN) return;
        this.onmessage?.({ data: JSON.stringify(obj) });
      }
      close() {
        if (this.readyState === MockGeminiWebSocket.CLOSED) return;
        this.readyState = MockGeminiWebSocket.CLOSED;
        this.onclose?.(new Event("close"));
      }
    }
    window.WebSocket = MockGeminiWebSocket;

    window.__SOAK_DRIVER__ = {
      emitUtterance(text) {
        if (!activeSocket || activeSocket.readyState !== 1) return false;
        metrics.utterancesEmitted++;
        activeSocket._deliver({
          serverContent: {
            inputTranscription: { text },
          },
        });
        return true;
      },
      triggerGoAway() {
        if (!activeSocket || activeSocket.readyState !== 1) return false;
        metrics.goAwayInjected++;
        const current = activeSocket;
        current._deliver({ goAway: { timeLeft: "5s" } });
        current.close();
        return true;
      },
      sample() {
        if (typeof window.gc === "function") window.gc();
        const mem = performance.memory
          ? {
              usedJSHeapSize: performance.memory.usedJSHeapSize,
              totalJSHeapSize: performance.memory.totalJSHeapSize,
              jsHeapSizeLimit: performance.memory.jsHeapSizeLimit,
            }
          : null;
        const latestAudio = metrics.activeAudioContexts.at(-1);
        return {
          timestamp: new Date().toISOString(),
          domNodes: document.querySelectorAll("*").length,
          transcriptRows: document.querySelectorAll(".transcript-row").length,
          memory: mem,
          audioContext: latestAudio
            ? {
                state: latestAudio.state,
                sampleRate: latestAudio.sampleRate,
                currentTime: Number(latestAudio.currentTime.toFixed(3)),
                created: metrics.audioContextsCreated,
                closed: metrics.audioContextsClosed,
                resumeCalls: metrics.audioResumeCalls,
                transitions: metrics.audioStateTransitions.length,
              }
            : null,
          stream: {
            socketsCreated: metrics.socketsCreated,
            goAwayInjected: metrics.goAwayInjected,
            audioFramesSent: metrics.audioFramesSent,
            utterancesEmitted: metrics.utterancesEmitted,
          },
        };
      },
    };
  });

  const startedAt = Date.now();
  const samples = [];
  const capStats = {
    autoReconnects: 0,
    reconnectCapStops: 0,
    reconnectCapRecoveries: 0,
    capErrors: [],
  };

  try {
    await page.goto(opts.url, { waitUntil: "networkidle" });

    // Click Start Listening ("开始听讲")
    const startButton = page.getByRole("button", { name: /开始听讲/ });
    await startButton.waitFor({ state: "visible", timeout: 15_000 });
    await startButton.click();

    // Wait for mock Gemini Live socket and real AudioContext to initialize
    await page.waitForFunction(
      () =>
        window.__SOAK_METRICS__?.socketsCreated >= 1 &&
        window.__SOAK_METRICS__?.audioContextsCreated >= 1,
      { timeout: 15_000 },
    );

    const baseline = await page.evaluate(() => window.__SOAK_DRIVER__.sample());
    samples.push({ phase: "baseline", segment: 0, ...baseline });

    for (let i = 1; i <= opts.segments; i++) {
      // Wait for socket to be open after any reconnect
      await page.waitForFunction(
        (text) => window.__SOAK_DRIVER__.emitUtterance(text),
        `Browser soak segment ${i}: analyzing continuous lecture transcription, contextual translation, and DOM rendering stability.`,
        { timeout: 10_000 },
      );

      if (opts.goAwayEvery > 0 && i % opts.goAwayEvery === 0 && i < opts.segments) {
        const before = await page.evaluate(() => ({
          socketsCreated: window.__SOAK_METRICS__.socketsCreated,
          audioContextsCreated: window.__SOAK_METRICS__.audioContextsCreated,
          audioContextsClosed: window.__SOAK_METRICS__.audioContextsClosed,
        }));

        await page.evaluate(() => window.__SOAK_DRIVER__.triggerGoAway());

        // GeminiLive caps auto-reconnects (10/session, 4/minute). Wait for either
        // an automatic reconnect socket OR a clean cap-induced stop with resume UI.
        const outcomeHandle = await page.waitForFunction(
          ({ socketsBefore, audioClosedBefore }) => {
            const metrics = window.__SOAK_METRICS__;
            if (metrics.socketsCreated >= socketsBefore + 1) {
              return { status: "reconnected" };
            }
            const alertText =
              document.querySelector('.error-banner[role="alert"]')?.textContent?.trim() ?? "";
            const resumeBtn = Array.from(document.querySelectorAll("button")).find((btn) =>
              /继续听讲|开始听讲/.test(btn.textContent ?? ""),
            );
            const capped =
              /重连上限|已停止自动重连/.test(alertText) &&
              resumeBtn &&
              !resumeBtn.disabled &&
              metrics.audioContextsClosed > audioClosedBefore;
            if (capped) {
              return { status: "capped", error: alertText };
            }
            return false;
          },
          {
            socketsBefore: before.socketsCreated,
            audioClosedBefore: before.audioContextsClosed,
          },
          { timeout: 15_000 },
        );
        const outcome = await outcomeHandle.jsonValue();

        if (outcome.status === "reconnected") {
          capStats.autoReconnects++;
        } else if (outcome.status === "capped") {
          capStats.reconnectCapStops++;
          if (outcome.error && !capStats.capErrors.includes(outcome.error)) {
            capStats.capErrors.push(outcome.error);
          }

          // Explicitly verify user recovery after hitting the reconnect cap
          const resumeButton = page.getByRole("button", { name: /继续听讲|开始听讲/ });
          await resumeButton.waitFor({ state: "visible", timeout: 5_000 });
          await resumeButton.click();

          await page.waitForFunction(
            ({ socketsBefore, audioCreatedBefore }) =>
              window.__SOAK_METRICS__.socketsCreated >= socketsBefore + 1 &&
              window.__SOAK_METRICS__.audioContextsCreated >= audioCreatedBefore + 1,
            {
              socketsBefore: before.socketsCreated,
              audioCreatedBefore: before.audioContextsCreated,
            },
            { timeout: 15_000 },
          );
          capStats.reconnectCapRecoveries++;
        }
      }

      if (opts.intervalMs > 0) {
        await page.waitForTimeout(opts.intervalMs);
      }

      if (i % opts.sampleEvery === 0 || i === opts.segments) {
        const sample = await page.evaluate(() => window.__SOAK_DRIVER__.sample());
        samples.push({ phase: "stream", segment: i, ...sample });
      }
    }

    if (opts.screenshot) {
      await page.screenshot({ path: opts.screenshot, fullPage: false });
    }

    // Stop recording cleanly
    const stopButton = page.getByRole("button", { name: /停止听讲/ });
    if (await stopButton.isVisible()) {
      await stopButton.click();
    }
    await page.waitForTimeout(2000);

    const finalSample = await page.evaluate(() => window.__SOAK_DRIVER__.sample());
    samples.push({ phase: "stopped", segment: opts.segments, ...finalSample });

    const baselineHeap = baseline.memory?.usedJSHeapSize ?? 0;
    const peakHeap = Math.max(
      ...samples.map((s) => s.memory?.usedJSHeapSize ?? 0),
    );
    const heapDeltaBytes = Math.max(0, peakHeap - baselineHeap);
    const peakDomNodes = Math.max(...samples.map((s) => s.domNodes));

    const budgetViolations = [];
    if (heapDeltaBytes > opts.maxHeapDeltaMb * 1024 * 1024) {
      budgetViolations.push(
        `Peak JS heap delta ${(heapDeltaBytes / (1024 * 1024)).toFixed(2)} MiB exceeded ${opts.maxHeapDeltaMb} MiB`,
      );
    }
    if (peakDomNodes > opts.maxDomNodes) {
      budgetViolations.push(
        `Peak DOM nodes ${peakDomNodes} exceeded ceiling ${opts.maxDomNodes}`,
      );
    }
    if (!baseline.audioContext || baseline.audioContext.created < 1) {
      budgetViolations.push("No real AudioContext was created during soak");
    }
    if (
      finalSample.audioContext &&
      finalSample.audioContext.created !== finalSample.audioContext.closed
    ) {
      budgetViolations.push(
        `AudioContext leak detected: created=${finalSample.audioContext.created}, closed=${finalSample.audioContext.closed}`,
      );
    }
    if (capStats.reconnectCapRecoveries !== capStats.reconnectCapStops) {
      budgetViolations.push(
        `Reconnect-cap recovery mismatch: stops=${capStats.reconnectCapStops}, recoveries=${capStats.reconnectCapRecoveries}`,
      );
    }
    const plannedGoAways =
      opts.goAwayEvery > 0 ? Math.floor((opts.segments - 1) / opts.goAwayEvery) : 0;
    if (plannedGoAways > 4 && capStats.reconnectCapRecoveries < 1) {
      budgetViolations.push(
        `Expected at least 1 reconnect-cap recovery across ${plannedGoAways} goAway cycles, observed ${capStats.reconnectCapRecoveries}`,
      );
    }

    const report = {
      url: opts.url,
      durationMs: Date.now() - startedAt,
      config: {
        segments: opts.segments,
        intervalMs: opts.intervalMs,
        goAwayEvery: opts.goAwayEvery,
        sampleEvery: opts.sampleEvery,
        maxHeapDeltaMb: opts.maxHeapDeltaMb,
        maxDomNodes: opts.maxDomNodes,
      },
      summary: {
        pass: budgetViolations.length === 0,
        budgetViolations,
        baselineHeapMiB: Number((baselineHeap / (1024 * 1024)).toFixed(2)),
        peakHeapMiB: Number((peakHeap / (1024 * 1024)).toFixed(2)),
        heapDeltaMiB: Number((heapDeltaBytes / (1024 * 1024)).toFixed(2)),
        peakDomNodes,
        finalTranscriptRows: finalSample.transcriptRows,
        audioContext: finalSample.audioContext,
        stream: {
          ...finalSample.stream,
          autoReconnects: capStats.autoReconnects,
          reconnectCapStops: capStats.reconnectCapStops,
          reconnectCapRecoveries: capStats.reconnectCapRecoveries,
          capErrors: capStats.capErrors,
        },
        api: {
          tokenRequests: apiStats.tokenRequests,
          draftTranslations: apiStats.draftTranslations,
          refinementRequests: apiStats.refinementRequests,
          segmentSaves: apiStats.segmentSaves,
          uniqueSavedSegments: apiStats.savedSegmentIds.size,
        },
      },
      samples,
    };

    await writeFile(opts.out, JSON.stringify(report, null, 2) + "\n", "utf8");
    console.log(
      `${report.summary.pass ? "PASS" : "FAIL"} browser soak (${opts.segments} segments in ${report.durationMs}ms) | ` +
        `heapDelta=${report.summary.heapDeltaMiB}MiB peakDom=${peakDomNodes} ` +
        `audioState=${baseline.audioContext?.state ?? "none"}->${finalSample.audioContext?.state ?? "none"} ` +
        `goAway=${finalSample.stream.goAwayInjected} autoReconnects=${capStats.autoReconnects} ` +
        `capRecoveries=${capStats.reconnectCapRecoveries}/${capStats.reconnectCapStops} report=${opts.out}`,
    );

    if (!report.summary.pass) {
      console.error("Budget violations:\n- " + budgetViolations.join("\n- "));
      process.exitCode = 1;
    }
  } finally {
    await browser.close();
  }
}

run().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
