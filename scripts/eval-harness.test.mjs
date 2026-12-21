import test from "node:test";
import assert from "node:assert/strict";
import { runEvalHarness } from "./eval-harness.mjs";
import {
  computeCharBigramF1,
  computeTermRetention,
  computeWer,
} from "./eval-metrics.mjs";

test("eval metrics compute WER, Chinese bigram F1, and term retention accurately", () => {
  const exactWer = computeWer(
    "In supervised learning, the model learns.",
    "in supervised learning the model learns",
  );
  assert.equal(exactWer.wer, 0);
  assert.equal(exactWer.wordAccuracy, 1);

  const partialWer = computeWer("one two three four", "one two five four");
  assert.equal(partialWer.wer, 0.25);
  assert.equal(partialWer.wordAccuracy, 0.75);

  const exactF1 = computeCharBigramF1(
    "自然数包含于整数。",
    "自然数包含于整数",
  );
  assert.equal(exactF1.f1, 1);

  const terms = computeTermRetention(
    ["Raft", "O(n log n)", "99.9%"],
    "在 Raft 共识协议中维持 99.9% 可用性",
  );
  assert.deepEqual(terms.matched, ["Raft", "99.9%"]);
  assert.deepEqual(terms.missing, ["O(n log n)"]);
  assert.equal(terms.score, 0.6667);
});

test("eval harness replays fixed lecture audio and transcript fixtures and reports usage + quality", async () => {
  const report = await runEvalHarness({ mode: "fixture" });
  assert.equal(report.mode, "fixture");
  assert.ok(report.summary.audioFixtures >= 2);
  assert.ok(report.summary.translationFixtures >= 3);
  assert.equal(report.summary.avgRestWer, 0);
  assert.equal(report.summary.avgLiveWer, 0);
  assert.equal(report.summary.allGroupingsValid, true);
  assert.ok(report.summary.avgDraftBigramF1 > 0.75);
  assert.ok(report.summary.avgRefineBigramF1 > 0.75);
  assert.equal(report.summary.avgTermRetention, 1);

  // Verify token usage across all four endpoints
  assert.ok(report.usage.totals.promptTokens > 0);
  assert.ok(report.usage.totals.completionTokens > 0);
  assert.ok(report.usage.totals.totalTokens > 0);
  assert.ok(report.usage.totals.reasoningTokens > 0);
  assert.ok(report.usage.totals.audioTokens > 0);
  assert.ok(report.usage.byEndpoint.gemini_transcribe);
  assert.ok(report.usage.byEndpoint.gemini_live);
  assert.ok(report.usage.byEndpoint.translate_draft);
  assert.ok(report.usage.byEndpoint.translate_refine);
});
