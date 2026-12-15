// Runs the eval cases against the local services and writes the scores to packages/evals/results/.
// With a real model this costs money: npm run evals -- --provider anthropic
// To check the eval itself without a model or a key:  npm run evals -- --stand-in
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { modelConfig } from "@clinicflow/agent/config";
import { createModel } from "@clinicflow/agent/model";
import { setting } from "@clinicflow/runs/env";
import { createFhirClient } from "@clinicflow/tools/fhir";
import { loadCases } from "./case.ts";
import { undoCase } from "./cleanup.ts";
import { printReport, summarize } from "./report.ts";
import { runCase, type CaseServices } from "./run-case.ts";
import { type CaseScore, scoreCase } from "./score.ts";
import { standIn } from "./stand-in.ts";

const ROOT = new URL("../../../", import.meta.url).pathname;
const { values: args } = parseArgs({
  options: {
    provider: { type: "string" }, // overrides PROVIDER from .env
    "stand-in": { type: "boolean", default: false },
    only: { type: "string" }, // run only cases whose id starts with this
  },
});

const fhirUrl = setting("FHIR_URL");
const env = { ...process.env, ...(args.provider && { PROVIDER: args.provider }) };
const models = args["stand-in"] ? null : { small: modelConfig(env, "small"), large: modelConfig(env, "large") };
const label = models ? models.small.provider : "stand-in";
const base = {
  fhir: createFhirClient(fhirUrl),
  payer: { baseUrl: setting("PAYER_URL") },
  messaging: { baseUrl: setting("MESSAGING_URL") },
  now: () => new Date(),
  logError: (runId: string, error: unknown) => console.error(`Run ${runId}:`, error),
};

// The cases expect the synthetic clinic. Without it every case would fail for a reason that has nothing to do with the agent.
const seeded = await base.fhir.search("Patient", [["_id", "harpreet-singh"]]);
if (!seeded.ok || seeded.data.length === 0) throw new Error("The FHIR server has no synthetic clinic. Run npm run infra:up and npm run seed");

const cases = (await loadCases(join(ROOT, "data/eval-cases"))).filter((c) => c.id.startsWith(args.only ?? ""));
console.log(`${cases.length} cases, ${models ? `${label}: ${models.small.model} and ${models.large.model}` : "stand-in model"}\n`);

const scores: CaseScore[] = [];
for (const evalCase of cases) {
  const connectModel = models
    ? (size: "small" | "large", onCall: Parameters<CaseServices["connectModel"]>[1]) => createModel({ ...models[size], onCall })
    : standIn(evalCase);
  if (!connectModel) {
    console.log(`- ${evalCase.id}: skipped, the stand-in needs the full expected record`);
    continue;
  }
  const result = await runCase(evalCase, { ...base, connectModel });
  // Undo first: if it fails, the eval stops, because the next cases would start from other data.
  await undoCase(fhirUrl, result);
  const score = scoreCase(evalCase, result);
  scores.push(score);
  console.log(`${score.pass ? "✓" : "✗"} ${evalCase.id}`);
}

const summary = summarize(scores);
console.log(`\n${printReport(scores, summary)}`);

// The file is named after the commit, so a result can always be traced to the code that made it.
// Uncommitted changes are marked, because then the commit alone does not tell what ran.
const git = (...a: string[]) => execFileSync("git", a, { cwd: ROOT, encoding: "utf8" }).trim();
const sha = git("rev-parse", "--short", "HEAD");
const dirty = git("status", "--porcelain") !== "";
const file = join(ROOT, "packages/evals/results", `${sha}${dirty ? "-dirty" : ""}-${label}.json`);
await mkdir(join(ROOT, "packages/evals/results"), { recursive: true });
const modelNames = models ? { small: models.small.model, large: models.large.model } : null;
await writeFile(file, `${JSON.stringify({ sha, dirty, provider: label, models: modelNames, at: new Date().toISOString(), summary, scores }, null, 2)}\n`);
console.log(`\nSaved ${file.slice(ROOT.length)}`);
if (summary.evalErrors) process.exitCode = 1;
