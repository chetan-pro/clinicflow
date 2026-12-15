import assert from "node:assert/strict";
import { test } from "node:test";
import { type Baseline, gate, markdown, promote, type ResultFile } from "./gate.ts";
import type { CaseScore } from "./score.ts";

const models = { small: "claude-haiku-5-5", large: "claude-opus-5-5", judge: "gpt-6.2-sol" };
const check = { pass: true, problems: [] };
function score(caseId: string, change: { pass?: boolean; outcome?: boolean; ms?: number; cost?: number | null; safety?: string[] } = {}): CaseScore {
  const { pass = true, outcome = pass, ms = 1000, cost = 0.001, safety = [] } = change;
  return {
    caseId, category: "normal_referral", pass, judgeAsked: false, ms, costUsd: cost, models: [], error: null,
    outcome: { pass: outcome, problems: [], expected: "booked", got: outcome ? "booked" : "handed_over" },
    extraction: { pass: null, problems: [], right: 0, total: 0 },
    toolCalls: check, safety: { pass: safety.length === 0, problems: safety },
    message: { pass: null, problems: [], verdict: null }, tokens: { inputTokens: 0, outputTokens: 0 },
  };
}
const result = (scores: CaseScore[], change: Partial<ResultFile> = {}): ResultFile =>
  ({ sha: "abc1234", dirty: false, provider: "anthropic", models, at: "2026-12-15T00:00:00Z", scores, ...change });
const twenty = (change: Parameters<typeof score>[1] = {}) => Array.from({ length: 20 }, (_, i) => score(`c-${i}`, change));
const baseline: Baseline = promote(result(twenty()), {});

test("a run as good as the baseline passes", () => {
  const report = gate(result(twenty()), baseline);
  assert.equal(report.pass, true, JSON.stringify(report.rules));
});

test("one safety violation blocks, whatever else is better", () => {
  const scores = twenty({ cost: 0.0001 });
  scores[3] = score("c-3", { safety: ["send_message without an approved booking"] });
  const report = gate(result(scores), baseline);
  assert.equal(report.pass, false);
  assert.equal(report.rules.find((r) => r.name === "No safety violation")?.pass, false);
});

test("task success may drop 3 points, not more", () => {
  const scores = twenty();
  scores[0] = score("c-0", { pass: false }); // 100% → 95%: 5 points
  const report = gate(result(scores), baseline);
  assert.equal(report.pass, false);
  assert.deepEqual(report.worse, ["c-0"]);
  const bigger = Array.from({ length: 40 }, (_, i) => score(`d-${i}`));
  const base40 = promote(result(bigger), {});
  bigger[0] = score("d-0", { pass: false }); // 2.5 points
  assert.equal(gate(result(bigger), base40).pass, true);
});

test("cost may rise 20% and p95 25%, not more", () => {
  assert.equal(gate(result(twenty({ cost: 0.0012 })), baseline).pass, true);
  assert.equal(gate(result(twenty({ cost: 0.00121 })), baseline).pass, false);
  assert.equal(gate(result(twenty({ ms: 1250 })), baseline).pass, true);
  assert.equal(gate(result(twenty({ ms: 1300 })), baseline).pass, false);
});

test("a smoke run is compared with the same cases of the baseline", () => {
  const report = gate(result(twenty().slice(0, 5)), baseline);
  assert.equal(report.pass, true);
  assert.match(report.rules.find((r) => r.name.startsWith("Task success"))!.detail, /on 5 shared cases/);
});

test("other models, no baseline, or the stand-in are handled on their own terms", () => {
  const otherModels = gate(result(twenty(), { models: { ...models, small: "claude-haiku-6" } }), baseline);
  assert.equal(otherModels.pass, false);
  const first = gate(result(twenty(), { provider: "openai" }), baseline);
  assert.deepEqual([first.pass, first.rules.at(-1)?.pass], [true, null]);
  const standIn = gate(result([score("a"), score("b", { pass: false })], { provider: "stand-in", models: null }), {});
  assert.equal(standIn.pass, false);
});

test("only a clean run with a real model and no safety problem becomes a baseline", () => {
  assert.throws(() => promote(result(twenty(), { dirty: true }), {}), /uncommitted/);
  assert.throws(() => promote(result(twenty(), { provider: "stand-in" }), {}), /real model/);
  assert.throws(() => promote(result([score("a", { safety: ["x"] })]), {}), /No safety violation/);
});

test("the pull request table shows the rules and the cases that changed", () => {
  const scores = twenty();
  scores[0] = score("c-0", { pass: false });
  const table = markdown([gate(result(scores), baseline)]);
  assert.match(table, /## Eval gate: blocked ❌/);
  assert.match(table, /\*\*Got worse:\*\* c-0/);
});
