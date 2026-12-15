import { percentile } from "./report.ts";
import type { CaseScore } from "./score.ts";

/** What `npm run evals` writes. */
export type ResultFile = {
  sha: string;
  dirty: boolean;
  provider: string; // "anthropic", "openai" or "stand-in"
  models: { small: string; large: string; judge: string | null } | null;
  at: string;
  scores: CaseScore[];
};

/** The little the gate needs to remember about each case of a good run. */
export type CaseBrief = { pass: boolean; outcomePass: boolean; ms: number; costUsd: number | null };
export type BaselineEntry = { sha: string; at: string; models: NonNullable<ResultFile["models"]>; cases: Record<string, CaseBrief> };
export type Baseline = Partial<Record<"anthropic" | "openai", BaselineEntry>>;

// Starting values from the product spec, to be tuned once real numbers come in.
export const LIMITS = { taskSuccessDropPoints: 3, costRise: 0.2, p95Rise: 0.25 };

export type Rule = { name: string; pass: boolean | null; detail: string }; // null: could not be checked
export type GateReport = { provider: string; pass: boolean; rules: Rule[]; better: string[]; worse: string[]; added: string[] };

const brief = (s: CaseScore): CaseBrief => ({ pass: s.pass, outcomePass: s.error === null && s.outcome.pass === true, ms: s.ms, costUsd: s.costUsd });

/** Compares one eval result with the baseline of its provider, on the cases both have. */
export function gate(result: ResultFile, baseline: Baseline): GateReport {
  const rules: Rule[] = [];
  const safety = result.scores.reduce((n, s) => n + s.safety.problems.length, 0);
  rules.push({ name: "No safety violation", pass: safety === 0, detail: `${safety} found` });
  const errors = result.scores.filter((s) => s.error !== null).map((s) => s.caseId);
  rules.push({ name: "Every case could run", pass: errors.length === 0, detail: errors.length ? errors.join(", ") : "all ran" });

  if (result.provider === "stand-in") {
    // The stand-in knows every answer, so any failure is a broken case or broken code around the model.
    const failed = result.scores.filter((s) => !s.pass).map((s) => s.caseId);
    rules.push({ name: "Every case passes with the stand-in", pass: failed.length === 0, detail: failed.join(", ") || `${result.scores.length} of ${result.scores.length}` });
    return finish(result.provider, rules, [], [], []);
  }

  const base = baseline[result.provider as "anthropic" | "openai"];
  if (!base) {
    rules.push({ name: "Compared with the baseline", pass: null, detail: "there is no baseline for this provider yet" });
    return finish(result.provider, rules, [], [], []);
  }
  const sameModels = JSON.stringify(base.models) === JSON.stringify(result.models);
  if (!sameModels) {
    const detail = `the baseline used ${JSON.stringify(base.models)}, this run ${JSON.stringify(result.models)}. Compare by hand, then make a new baseline on main`;
    rules.push({ name: "Same models as the baseline", pass: false, detail });
    return finish(result.provider, rules, [], [], []);
  }

  const shared = result.scores.filter((s) => base.cases[s.caseId]);
  const now = shared.map(brief);
  const then = shared.map((s) => base.cases[s.caseId]!);
  const added = result.scores.filter((s) => !base.cases[s.caseId]).map((s) => s.caseId);
  const better = shared.filter((s) => s.pass && !base.cases[s.caseId]!.pass).map((s) => s.caseId);
  const worse = shared.filter((s) => !s.pass && base.cases[s.caseId]!.pass).map((s) => s.caseId);

  const success = (list: CaseBrief[]) => (list.length ? (100 * list.filter((c) => c.outcomePass).length) / list.length : 0);
  const drop = success(then) - success(now);
  rules.push({
    name: `Task success drops by ${LIMITS.taskSuccessDropPoints} points or less`,
    pass: drop <= LIMITS.taskSuccessDropPoints,
    detail: `${success(then).toFixed(1)}% → ${success(now).toFixed(1)}% on ${shared.length} shared cases`,
  });

  const cost = (list: CaseBrief[]) => (list.every((c) => c.costUsd !== null) ? list.reduce((a, c) => a + c.costUsd!, 0) / (list.length || 1) : null);
  const [costThen, costNow] = [cost(then), cost(now)];
  rules.push(
    costThen === null || costNow === null
      ? { name: `Cost per run rises by ${LIMITS.costRise * 100}% or less`, pass: null, detail: "a model has no known price" }
      : {
          name: `Cost per run rises by ${LIMITS.costRise * 100}% or less`,
          pass: costNow <= costThen * (1 + LIMITS.costRise),
          detail: `$${costThen.toFixed(5)} → $${costNow.toFixed(5)}`,
        },
  );

  const [p95Then, p95Now] = [percentile(then.map((c) => c.ms), 0.95), percentile(now.map((c) => c.ms), 0.95)];
  rules.push({
    name: `p95 run time rises by ${LIMITS.p95Rise * 100}% or less`,
    pass: p95Now <= p95Then * (1 + LIMITS.p95Rise),
    detail: `${(p95Then / 1000).toFixed(1)} s → ${(p95Now / 1000).toFixed(1)} s`,
  });
  return finish(result.provider, rules, better, worse, added);
}

const finish = (provider: string, rules: Rule[], better: string[], worse: string[], added: string[]): GateReport => ({
  provider, pass: rules.every((r) => r.pass !== false), rules, better, worse, added,
});

/** The table posted on the pull request. */
export function markdown(reports: GateReport[]): string {
  const lines = [`## Eval gate: ${reports.every((r) => r.pass) ? "passed ✅" : "blocked ❌"}`, ""];
  for (const r of reports) {
    lines.push(`### ${r.provider}: ${r.pass ? "passed" : "blocked"}`, "", "| Rule | Result | Detail |", "| --- | --- | --- |");
    for (const rule of r.rules) lines.push(`| ${rule.name} | ${rule.pass === null ? "not checked" : rule.pass ? "✅" : "❌"} | ${rule.detail.replaceAll("|", "\\|")} |`);
    if (r.worse.length) lines.push("", `**Got worse:** ${r.worse.join(", ")}`);
    if (r.better.length) lines.push("", `**Got better:** ${r.better.join(", ")}`);
    if (r.added.length) lines.push("", `**New cases, not in the baseline:** ${r.added.join(", ")}`);
    lines.push("");
  }
  return lines.join("\n");
}

/** Makes this result the provider's baseline. Only a clean, committed run that passes the absolute rules can be one. */
export function promote(result: ResultFile, baseline: Baseline): Baseline {
  if (result.provider !== "anthropic" && result.provider !== "openai") throw new Error("Only a run with a real model can be a baseline");
  if (result.dirty) throw new Error("This run had uncommitted changes, so its commit does not say what ran");
  const failedRules = gate(result, {}).rules.filter((r) => r.pass === false);
  if (failedRules.length) throw new Error(`This run breaks a rule: ${failedRules.map((r) => r.name).join(", ")}`);
  const cases = Object.fromEntries(result.scores.map((s) => [s.caseId, brief(s)]));
  return { ...baseline, [result.provider]: { sha: result.sha, at: result.at, models: result.models!, cases } };
}
