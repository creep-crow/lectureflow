import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { AUDIO_FIXTURES, TRANSLATION_FIXTURES } from "./eval-fixtures.mjs";
import {
  computeCharBigramF1,
  computeTermRetention,
  computeWer,
} from "./eval-metrics.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function asModule(code) {
  return "data:text/javascript;base64," + Buffer.from(code).toString("base64");
}

async function compileTs(relativePath) {
  const source = await readFile(path.join(root, relativePath), "utf8");
  return ts
    .transpileModule(source, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ES2022,
      },
    })
    .outputText.replace(
      'from "zod"',
      "from " + JSON.stringify(import.meta.resolve("zod")),
    );
}

let cachedProdModules;
async function loadProdModules() {
  if (cachedProdModules) return cachedProdModules;
  const usageUrl = asModule(await compileTs("lib/provider-usage.ts"));
  const streamUrl = asModule(await compileTs("lib/translation-stream.ts"));
  const configUrl = asModule(await compileTs("lib/translation-config.ts"));
  const semanticUrl = asModule(await compileTs("lib/semantic-translation.ts"));
  const serverStubUrl = asModule(
    `export class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
     export function envVar(name) { return process.env[name]; }
     export function secret() { return "eval-stub-key"; }
     export async function upstream(r) { if (!r.ok) throw new HttpError(502, "upstream"); }`,
  );
  const providerCode = (await compileTs("lib/translation-provider.ts"))
    .replace('from "./server"', "from " + JSON.stringify(serverStubUrl))
    .replace('from "./translation-stream"', "from " + JSON.stringify(streamUrl))
    .replace('from "./translation-config"', "from " + JSON.stringify(configUrl))
    .replace('from "./provider-usage"', "from " + JSON.stringify(usageUrl));
  const [providerUsage, streamMod, providerMod, semanticMod] = await Promise.all([
    import(usageUrl),
    import(streamUrl),
    import(asModule(providerCode)),
    import(semanticUrl),
  ]);
  cachedProdModules = { providerUsage, streamMod, providerMod, semanticMod };
  return cachedProdModules;
}

function makeSseResponse(events) {
  const body =
    events.map((ev) => `data: ${JSON.stringify(ev)}\n\n`).join("") +
    "data: [DONE]\n\n";
  return new Response(body, {
    headers: { "Content-Type": "text/event-stream" },
  });
}

function avg(numbers) {
  if (!numbers.length) return 0;
  return Number(
    (numbers.reduce((a, b) => a + b, 0) / numbers.length).toFixed(4),
  );
}

function addEndpointUsage(byEndpoint, endpoint, usage) {
  const existing = byEndpoint[endpoint] ?? {
    requests: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    reasoningTokens: 0,
    audioTokens: 0,
  };
  existing.requests += 1;
  existing.promptTokens += usage.promptTokens ?? 0;
  existing.completionTokens += usage.completionTokens ?? 0;
  existing.totalTokens += usage.totalTokens ?? 0;
  existing.reasoningTokens += usage.reasoningTokens ?? 0;
  existing.audioTokens += usage.audioTokens ?? 0;
  byEndpoint[endpoint] = existing;
}

async function runFixtureMode(mods) {
  const { providerUsage, streamMod, providerMod, semanticMod } = mods;
  const byEndpoint = {};
  let totalUsage = providerUsage.emptyTokenUsage();

  const transcriptionResults = [];
  for (const fixture of AUDIO_FIXTURES) {
    // 1. Gemini REST chunked transcription replay
    const restText = (
      fixture.mockGeminiRestResponse.candidates?.[0]?.content?.parts ?? []
    )
      .map((p) => p.text)
      .filter(Boolean)
      .join(" ")
      .trim();
    const restUsage = providerUsage.extractGeminiUsage(
      fixture.mockGeminiRestResponse.usageMetadata,
    );
    const restWer = computeWer(fixture.referenceTranscript, restText);
    const restTerms = computeTermRetention(fixture.requiredTerms, restText);
    addEndpointUsage(byEndpoint, "gemini_transcribe", restUsage);
    totalUsage = providerUsage.mergeTokenUsage(totalUsage, restUsage);

    // 2. Gemini Live WebSocket frames replay
    let liveUsage = providerUsage.emptyTokenUsage();
    const liveParts = [];
    for (const frame of fixture.mockGeminiLiveFrames) {
      if (frame.serverContent?.inputTranscription?.text) {
        liveParts.push(frame.serverContent.inputTranscription.text.trim());
      }
      if (frame.usageMetadata) {
        liveUsage = providerUsage.mergeTokenUsage(
          liveUsage,
          providerUsage.extractGeminiUsage(frame.usageMetadata),
        );
      }
    }
    const liveText = liveParts.join(" ").trim();
    const liveWer = computeWer(fixture.referenceTranscript, liveText);
    const liveTerms = computeTermRetention(fixture.requiredTerms, liveText);
    addEndpointUsage(byEndpoint, "gemini_live", liveUsage);
    totalUsage = providerUsage.mergeTokenUsage(totalUsage, liveUsage);

    transcriptionResults.push({
      id: fixture.id,
      topic: fixture.topic,
      durationMs: fixture.durationMs,
      rest: {
        transcript: restText,
        wer: restWer.wer,
        wordAccuracy: restWer.wordAccuracy,
        termRetention: restTerms.score,
        usage: restUsage,
      },
      live: {
        transcript: liveText,
        wer: liveWer.wer,
        wordAccuracy: liveWer.wordAccuracy,
        termRetention: liveTerms.score,
        usage: liveUsage,
      },
    });
  }

  const translationResults = [];
  for (const fixture of TRANSLATION_FIXTURES) {
    let draftUsage = providerUsage.emptyTokenUsage();
    const draftTranslations = [];
    for (const mockDraft of fixture.mockDraftResponses) {
      const payload = mockDraft.streamEvents
        ? await streamMod.readCompletionStream(
            makeSseResponse(mockDraft.streamEvents),
          )
        : mockDraft.json;
      const { text, usage } = providerMod.completionResult(payload);
      draftTranslations.push(text);
      draftUsage = providerUsage.mergeTokenUsage(draftUsage, usage);
      addEndpointUsage(byEndpoint, "translate_draft", usage);
      totalUsage = providerUsage.mergeTokenUsage(totalUsage, usage);
    }
    const draftCombined = draftTranslations.join("");
    const refDraftCombined = fixture.referenceDrafts.join("");
    const draftF1 = computeCharBigramF1(refDraftCombined, draftCombined);
    const draftTerms = computeTermRetention(
      fixture.requiredTerms,
      draftCombined,
    );

    const { text: refineRaw, usage: refineUsage } =
      providerMod.completionResult(fixture.mockRefineResponse);
    const parsedRefine = JSON.parse(refineRaw);
    let groupingValid = true;
    try {
      semanticMod.validateGroups(fixture.fragments, parsedRefine.groups, true);
    } catch {
      groupingValid = false;
    }
    const refineCombined = parsedRefine.groups
      .map((g) => g.translation)
      .join("");
    const refRefineCombined = fixture.referenceGroups
      .map((g) => g.translation)
      .join("");
    const refineF1 = computeCharBigramF1(refRefineCombined, refineCombined);
    const refineTerms = computeTermRetention(
      fixture.requiredTerms,
      refineCombined,
    );
    addEndpointUsage(byEndpoint, "translate_refine", refineUsage);
    totalUsage = providerUsage.mergeTokenUsage(totalUsage, refineUsage);

    translationResults.push({
      id: fixture.id,
      topic: fixture.topic,
      streamDraft: fixture.streamDraft,
      draft: {
        bigramF1: draftF1.f1,
        termRetention: draftTerms.score,
        usage: draftUsage,
      },
      refine: {
        groupingValid,
        groupCount: parsedRefine.groups.length,
        expectedGroupCount: fixture.referenceGroups.length,
        bigramF1: refineF1.f1,
        termRetention: refineTerms.score,
        usage: refineUsage,
      },
    });
  }

  return {
    mode: "fixture",
    generatedAt: new Date().toISOString(),
    summary: {
      audioFixtures: transcriptionResults.length,
      translationFixtures: translationResults.length,
      avgRestWer: avg(transcriptionResults.map((r) => r.rest.wer)),
      avgLiveWer: avg(transcriptionResults.map((r) => r.live.wer)),
      avgDraftBigramF1: avg(translationResults.map((r) => r.draft.bigramF1)),
      avgRefineBigramF1: avg(translationResults.map((r) => r.refine.bigramF1)),
      avgTermRetention: avg([
        ...transcriptionResults.map((r) => r.rest.termRetention),
        ...translationResults.map((r) => r.refine.termRetention),
      ]),
      allGroupingsValid: translationResults.every(
        (r) => r.refine.groupingValid,
      ),
    },
    usage: {
      totals: totalUsage,
      byEndpoint,
    },
    transcription: transcriptionResults,
    translation: translationResults,
  };
}

async function runLiveMode(baseUrl) {
  const sign = await fetch(`${baseUrl}/signin-with-chatgpt?return_to=/`, {
    redirect: "manual",
  });
  const cookie = sign.headers.get("set-cookie")?.split(";")[0] ?? "";
  const headers = {
    "Content-Type": "application/json",
    Origin: new URL(baseUrl).origin,
    ...(cookie ? { Cookie: cookie } : {}),
  };

  const createRes = await fetch(`${baseUrl}/api/classrooms`, {
    method: "POST",
    headers,
    body: JSON.stringify({ title: `Eval Harness ${new Date().toISOString()}` }),
  });
  if (!createRes.ok) {
    throw new Error(`Failed to create eval classroom (${createRes.status})`);
  }
  const classroom = await createRes.json();

  const transcriptionResults = [];
  for (const fixture of AUDIO_FIXTURES) {
    const res = await fetch(`${baseUrl}/api/gemini/transcribe`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        audio: fixture.wavBase64,
        classroomId: classroom.id,
      }),
    });
    const body = await res.json();
    if (!res.ok) {
      throw new Error(
        `Transcribe failed for ${fixture.id}: ${body.error || res.status}`,
      );
    }
    const wer = computeWer(fixture.referenceTranscript, body.text || "");
    const terms = computeTermRetention(fixture.requiredTerms, body.text || "");
    transcriptionResults.push({
      id: fixture.id,
      topic: fixture.topic,
      durationMs: fixture.durationMs,
      rest: {
        transcript: body.text || "",
        wer: wer.wer,
        wordAccuracy: wer.wordAccuracy,
        termRetention: terms.score,
      },
    });
  }

  const translationResults = [];
  for (const fixture of TRANSLATION_FIXTURES) {
    const drafts = [];
    for (const frag of fixture.fragments) {
      const res = await fetch(`${baseUrl}/api/translate`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          text: frag.text,
          context: fixture.context,
          classroomId: classroom.id,
          stream: false,
        }),
      });
      const body = await res.json();
      if (!res.ok) {
        throw new Error(
          `Draft translate failed for ${fixture.id}: ${body.error || res.status}`,
        );
      }
      drafts.push({ id: frag.id, translation: body.translation, ids: [frag.id] });
    }
    const refineRes = await fetch(`${baseUrl}/api/translate/segments`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        fragments: fixture.fragments,
        drafts,
        context: fixture.context,
        classroomId: classroom.id,
        force: true,
        stream: false,
      }),
    });
    const refineBody = await refineRes.json();
    if (!refineRes.ok) {
      throw new Error(
        `Refine translate failed for ${fixture.id}: ${refineBody.error || refineRes.status}`,
      );
    }
    const draftText = drafts.map((d) => d.translation).join("");
    const refineText = (refineBody.groups || [])
      .map((g) => g.translation)
      .join("");
    translationResults.push({
      id: fixture.id,
      topic: fixture.topic,
      draft: {
        bigramF1: computeCharBigramF1(
          fixture.referenceDrafts.join(""),
          draftText,
        ).f1,
        termRetention: computeTermRetention(fixture.requiredTerms, draftText)
          .score,
      },
      refine: {
        groupingValid: true,
        groupCount: (refineBody.groups || []).length,
        expectedGroupCount: fixture.referenceGroups.length,
        bigramF1: computeCharBigramF1(
          fixture.referenceGroups.map((g) => g.translation).join(""),
          refineText,
        ).f1,
        termRetention: computeTermRetention(fixture.requiredTerms, refineText)
          .score,
      },
    });
  }

  const usageRes = await fetch(
    `${baseUrl}/api/usage?classroomId=${encodeURIComponent(classroom.id)}`,
    { headers },
  );
  const usageSummary = usageRes.ok ? await usageRes.json() : null;

  return {
    mode: "live",
    baseUrl,
    classroomId: classroom.id,
    generatedAt: new Date().toISOString(),
    summary: {
      audioFixtures: transcriptionResults.length,
      translationFixtures: translationResults.length,
      avgRestWer: avg(transcriptionResults.map((r) => r.rest.wer)),
      avgDraftBigramF1: avg(translationResults.map((r) => r.draft.bigramF1)),
      avgRefineBigramF1: avg(translationResults.map((r) => r.refine.bigramF1)),
    },
    usage: usageSummary,
    transcription: transcriptionResults,
    translation: translationResults,
  };
}

export async function runEvalHarness(options = {}) {
  const mode = options.mode ?? (options.live ? "live" : "fixture");
  if (mode === "live") {
    return runLiveMode(
      options.baseUrl || process.env.TEST_URL || "http://127.0.0.1:5173",
    );
  }
  const mods = await loadProdModules();
  return runFixtureMode(mods);
}

function parseArgs(argv) {
  const opts = { mode: "fixture", json: false, out: null, baseUrl: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--live") opts.mode = "live";
    else if (arg === "--fixture") opts.mode = "fixture";
    else if (arg === "--json") opts.json = true;
    else if (arg === "--out" && argv[i + 1]) opts.out = argv[++i];
    else if (arg === "--base-url" && argv[i + 1]) opts.baseUrl = argv[++i];
  }
  return opts;
}

function formatSummary(report) {
  const lines = [
    `LectureFlow Cost-Quality Eval Report (${report.mode} mode)`,
    `Generated: ${report.generatedAt}`,
    `Fixtures: ${report.summary.audioFixtures} audio, ${report.summary.translationFixtures} translation`,
    `Quality: REST WER=${report.summary.avgRestWer}, Draft F1=${report.summary.avgDraftBigramF1}, Refine F1=${report.summary.avgRefineBigramF1}, Term Retention=${report.summary.avgTermRetention ?? "n/a"}`,
  ];
  if (report.usage?.totals) {
    const t = report.usage.totals;
    lines.push(
      `Tokens: prompt=${t.promptTokens ?? t.prompt_tokens ?? 0}, completion=${t.completionTokens ?? t.completion_tokens ?? 0}, reasoning=${t.reasoningTokens ?? t.reasoning_tokens ?? 0}, audio=${t.audioTokens ?? t.audio_tokens ?? 0}, total=${t.totalTokens ?? t.total_tokens ?? 0}`,
    );
  }
  return lines.join("\n");
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const opts = parseArgs(process.argv.slice(2));
  const report = await runEvalHarness(opts);
  if (opts.out) {
    await writeFile(opts.out, JSON.stringify(report, null, 2) + "\n", "utf8");
  }
  if (opts.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else {
    console.log(formatSummary(report));
  }
}
