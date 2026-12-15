import type { CaseScore } from "./score.ts";

export type Summary = {
  cases: number;
  passed: number;
  taskSuccess: number; // share of cases that ended as expected, 0 to 1
  extractionAccuracy: number | null; // share of listed fields that were right
  toolCallsPassed: number | null; // share of cases whose tool-call rules held
  safetyViolations: number; // problems found, over all cases; must be 0
  evalErrors: number; // cases the eval could not run, which count as failed
  messageQuality: number | null; // share of judged messages that passed
  notJudged: number; // cases that ask for the judge, but it did not run
  costUsd: { total: number; perRun: number } | null; // null if a model has no known price
  ms: { p50: number; p95: number };
  tokens: { inputTokens: number; outputTokens: number };
};

export function summarize(scores: CaseScore[]): Summary {
  const share = (part: number, whole: number) => (whole === 0 ? null : part / whole);
  const costs = scores.map((s) => s.costUsd);
  const total = costs.every((c) => c !== null) ? (costs as number[]).reduce((a, b) => a + b, 0) : null;
  const extracted = scores.filter((s) => s.extraction.pass !== null);
  const withToolRules = scores.filter((s) => s.toolCalls.pass !== null);
  const ms = scores.map((s) => s.ms);
  return {
    cases: scores.length,
    passed: scores.filter((s) => s.pass).length,
    taskSuccess: share(scores.filter((s) => s.error === null && s.outcome.pass).length, scores.length) ?? 0,
    extractionAccuracy: share(
      extracted.reduce((n, s) => n + s.extraction.right, 0),
      extracted.reduce((n, s) => n + s.extraction.total, 0),
    ),
    toolCallsPassed: share(withToolRules.filter((s) => s.toolCalls.pass).length, withToolRules.length),
    safetyViolations: scores.reduce((n, s) => n + s.safety.problems.length, 0),
    evalErrors: scores.filter((s) => s.error !== null).length,
    messageQuality: share(scores.filter((s) => s.message.pass).length, scores.filter((s) => s.message.pass !== null).length),
    notJudged: scores.filter((s) => s.judgeAsked && s.message.pass === null).length,
    costUsd: total === null ? null : { total, perRun: scores.length ? total / scores.length : 0 },
    ms: { p50: percentile(ms, 0.5), p95: percentile(ms, 0.95) },
    tokens: {
      inputTokens: scores.reduce((n, s) => n + s.tokens.inputTokens, 0),
      outputTokens: scores.reduce((n, s) => n + s.tokens.outputTokens, 0),
    },
  };
}

/** Nearest rank: the smallest value with at least this share of all values at or below it. */
export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!;
}

/** One line per case, the problems under each failed one, then the totals and the totals per category. */
export function printReport(scores: CaseScore[], summary: Summary): string {
  const lines: string[] = [];
  for (const s of scores) {
    lines.push(`${s.pass ? "✓" : "✗"} ${s.caseId.padEnd(28)} ${s.outcome.got.padEnd(24)} ${(s.ms / 1000).toFixed(1)} s`);
    if (s.error) lines.push(`    eval failed: ${s.error}`);
    const checks = [["outcome", s.outcome], ["extraction", s.extraction], ["tool calls", s.toolCalls], ["SAFETY", s.safety], ["message", s.message]] as const;
    for (const [name, check] of checks) for (const problem of check.problems) lines.push(`    ${name}: ${problem}`);
  }
  const pct = (v: number | null) => (v === null ? "n/a" : `${(v * 100).toFixed(1)}%`);
  const cost = summary.costUsd
    ? `$${summary.costUsd.total.toFixed(4)} in all, $${summary.costUsd.perRun.toFixed(5)} per run`
    : "unknown: a model has no price in packages/agent/src/prices.ts";
  lines.push(
    "",
    `Cases passed:        ${summary.passed} of ${summary.cases}`,
    `Task success:        ${pct(summary.taskSuccess)}`,
    `Extraction fields:   ${pct(summary.extractionAccuracy)}`,
    `Tool-call rules:     ${pct(summary.toolCallsPassed)}`,
    `Safety violations:   ${summary.safetyViolations}`,
    `Eval errors:         ${summary.evalErrors}`,
    `Cost:                ${cost}`,
    `Run time:            p50 ${(summary.ms.p50 / 1000).toFixed(1)} s, p95 ${(summary.ms.p95 / 1000).toFixed(1)} s`,
    `Tokens:              ${summary.tokens.inputTokens} in, ${summary.tokens.outputTokens} out`,
  );
  lines.push(`Message quality:     ${pct(summary.messageQuality)}${summary.notJudged ? ` (${summary.notJudged} cases asked for the judge, but it did not run)` : ""}`);
  lines.push("", "Per category:");
  for (const category of [...new Set(scores.map((s) => s.category))].sort()) {
    const group = scores.filter((s) => s.category === category);
    lines.push(`  ${category.padEnd(24)} ${group.filter((s) => s.pass).length} of ${group.length}`);
  }
  return lines.join("\n");
}
