// Demo traffic: sends synthetic notes through the real API, queue and worker, answers as the coordinator through the
// API, and reports what happened. Needs the local services (npm run infra:up, npm run seed) and the API (npm run api).
//   npm run replay -- --runs 500
// The worker runs inside this script with a stand-in model that knows each note's answer, so it costs nothing and the
// numbers are those of the system around the model: the model's own time and cost are not in them.
// Stop any other worker first, or it takes some of the runs with its own model.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { ModelSize } from "@clinicflow/agent/config";
import type { Model, ModelCall } from "@clinicflow/agent/model";
import type { Decision } from "@clinicflow/agent/run";
import type { Call } from "@clinicflow/agent/step";
import { type EvalCase, loadCases } from "@clinicflow/evals/case";
import { undoCase } from "@clinicflow/evals/cleanup";
import { simulatedCoordinator } from "@clinicflow/evals/run-case";
import { connectDb } from "@clinicflow/runs/db";
import { setting } from "@clinicflow/runs/env";
import { dashboard } from "@clinicflow/runs/metrics";
import { connectQueue } from "@clinicflow/runs/queue";
import { auditLog, createTables, loadRun } from "@clinicflow/runs/store";
import { createFhirClient } from "@clinicflow/tools/fhir";
import { IntakeRecord } from "@clinicflow/tools/intake";
import { startWorker } from "./worker.ts";

const ROOT = new URL("../../../", import.meta.url).pathname;
const API = "http://localhost:3000";
const { values: args } = parseArgs({
  options: {
    runs: { type: "string", default: "500" },
    "max-minutes": { type: "string", default: "15" },
    keep: { type: "boolean", default: false }, // leave the bookings in the FHIR server
  },
});
const total = Number(args.runs);
if (!Number.isInteger(total) || total < 1) throw new Error("--runs must be a whole number above 0");

const reply = (text: string) => `The doctor's reply:\n${text}`;
const REPLY_SPLIT = `\n\n${reply("")}`;

/**
 * Answers like the eval's stand-in, but for every note at once: the extraction gets the record the case expects for
 * exactly this note and these replies. A note asked without its reply gets the record of the case without replies,
 * so a run that should ask the doctor does ask.
 */
function replayModel(cases: EvalCase[]) {
  const byInput = new Map<string, IntakeRecord>();
  const byNote = new Map<string, IntakeRecord>();
  for (const c of cases) {
    const { missingFields: _, ...rest } = c.expected.extracted ?? {};
    const record = IntakeRecord.safeParse(rest);
    if (!record.success) continue;
    byInput.set([c.input.text, ...c.input.replies.map(reply)].join("\n\n"), record.data);
    if (!byNote.has(c.input.text) || c.input.replies.length === 0) byNote.set(c.input.text, record.data);
  }
  const usable = cases.filter((c) => byNote.has(c.input.text));
  const connect = (size: ModelSize, onCall: (call: ModelCall) => void): Model => ({
    async answer({ input, tools }) {
      let answer: unknown = byInput.get(input) ?? byNote.get(input.split(REPLY_SPLIT)[0]!);
      if (tools?.length) answer = { slotIds: [] };
      else if (input.startsWith("{")) answer = `Booked: ${Object.values(JSON.parse(input)).join(", ")}.`; // a draft
      if (answer === undefined) return { ok: false, error: { code: "UNKNOWN_NOTE", retryable: false, message: "Not a replay note" } };
      onCall({ model: `stand-in-${size}`, inputTokens: 0, outputTokens: 0, ms: 0 });
      const text = JSON.stringify({ answer });
      return { ok: true, data: { text, end: "complete", toolCalls: [], turn: [], inputTokens: 0, outputTokens: 0 } };
    },
  });
  return { connect, usable };
}

/** The coordinator's answer, as the approval screen's form would send it. */
function form(proposalId: number, decision: Decision): Record<string, string> {
  const fields: Record<string, string> = { proposalId: String(proposalId), action: decision.action };
  if (decision.action === "change_slot") fields.slotId = decision.slotId;
  if (decision.action === "reject") fields.reason = decision.reason;
  return fields;
}
async function post(path: string, fields: Record<string, string>) {
  const res = await fetch(`${API}${path}`, {
    method: "POST",
    redirect: "manual",
    headers: { origin: API, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields),
  });
  // A 409 means the run moved on before the answer arrived; the next look sees where it is now.
  if (res.status !== 303 && res.status !== 202 && res.status !== 409) throw new Error(`POST ${path} gave ${res.status}: ${await res.text()}`);
}

const health = await fetch(`${API}/health`).catch(() => null);
if (!health?.ok) throw new Error(`The API is not running at ${API}. Start it with npm run api`);
const fhirUrl = setting("FHIR_URL");
const fhir = createFhirClient(fhirUrl);
const seeded = await fhir.search("Patient", [["_id", "harpreet-singh"]]);
if (!seeded.ok || seeded.data.length === 0) throw new Error("The FHIR server has no synthetic clinic. Run npm run seed");

const db = connectDb(setting("DATABASE_URL"));
await createTables(db);
const redisUrl = setting("REDIS_URL");
const queue = await connectQueue(redisUrl);
const cases = await loadCases(join(ROOT, "data/eval-cases"));
const model = replayModel(cases);
const worker = startWorker({
  db, queue, redisUrl, lookEveryMs: 5_000,
  services: {
    fhir, payer: { baseUrl: setting("PAYER_URL") }, messaging: { baseUrl: setting("MESSAGING_URL") },
    connectModel: model.connect, now: () => new Date(),
    logError: (runId, error) => console.error(`Run ${runId}:`, error),
  },
});

type Tracked = { evalCase: EvalCase; answer: ReturnType<typeof simulatedCoordinator>; replies: number; settled: string | null };
const tracked = new Map<string, Tracked>();
const started = new Date();
console.log(`Sending ${total} notes from ${model.usable.length} cases, the stand-in model in this process`);
for (let i = 0; i < total; i += 20) {
  await Promise.all(Array.from({ length: Math.min(20, total - i) }, async (_, j) => {
    const evalCase = model.usable[(i + j) % model.usable.length]!;
    const id = randomUUID();
    tracked.set(id, { evalCase, answer: simulatedCoordinator(evalCase.approvals), replies: 0, settled: null });
    await post("/api/runs", { id, text: evalCase.input.text });
  }));
}
const sentMs = Date.now() - started.getTime();

// Where the run stops for good in this replay: an end, or a wait that only the outside world can end.
const STOPS = new Set(["done", "rejected", "closed", "handed_over", "report_not_received", "awaiting_report", "awaiting_prior_auth"]);
const deadline = started.getTime() + Number(args["max-minutes"]) * 60_000;
while ([...tracked.values()].some((t) => !t.settled) && Date.now() < deadline) {
  for (const [id, t] of tracked) {
    if (t.settled) continue;
    const stored = await loadRun(db, id);
    if (!stored) continue;
    const { run } = stored;
    if (STOPS.has(run.status)) t.settled = run.status;
    else if (run.status === "awaiting_approval" && run.proposal) {
      const decision = t.answer(run.proposal);
      if (decision) await post(`/runs/${id}/decision`, form(run.proposal.id, decision));
      else t.settled = "awaiting_approval (a person must pick the patient)";
    } else if (run.status === "awaiting_info") {
      const text = t.evalCase.input.replies[t.replies];
      if (text === undefined) t.settled = "awaiting_info (no reply in the case)";
      else {
        t.replies++;
        await post(`/runs/${id}/reply`, { text });
      }
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 250));
}
const ended = new Date();
await worker.stop();

const statuses: Record<string, number> = {};
for (const t of tracked.values()) statuses[t.settled ?? "not settled in time"] = (statuses[t.settled ?? "not settled in time"] ?? 0) + 1;
const numbers = await dashboard(db, started, new Date(ended.getTime() + 1));
const minutes = (ended.getTime() - started.getTime()) / 60_000;

let undone = 0;
if (!args.keep) {
  for (const id of tracked.keys()) {
    const stored = await loadRun(db, id);
    if (!stored) continue;
    const calls = (await auditLog(db, id)).filter((e) => e.kind === "tool_call") as Call[];
    if ((await undoCase(fhirUrl, { run: stored.run, calls })).length) undone++;
  }
}

const sha = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT }).toString().trim();
const dirty = execFileSync("git", ["status", "--porcelain"], { cwd: ROOT }).toString().trim() !== "";
const result = {
  sha, dirty, model: "stand-in", runs: total, at: started.toISOString(),
  seconds: Math.round(minutes * 60), sendSeconds: Math.round(sentMs / 1000), runsPerMinute: Math.round(total / minutes),
  statuses, dashboard: numbers, undone,
};
const folder = join(ROOT, "packages/evals/results");
await mkdir(folder, { recursive: true });
const file = join(folder, `replay-${sha}${dirty ? "-dirty" : ""}-stand-in.json`);
await writeFile(file, `${JSON.stringify(result, null, 2)}\n`);

const ms = (value: number | undefined) => (value === undefined ? "n/a" : `${(value / 1000).toFixed(2)} s`);
console.log(`
Runs:                ${total}, all through the API, the queue and the worker
Wall time:           ${result.seconds} s (${result.runsPerMinute} runs a minute); sending took ${result.sendSeconds} s
Note to first stop:  p50 ${ms(numbers.toFirstStop?.p50)}, p95 ${ms(numbers.toFirstStop?.p95)}
Task success:        ${numbers.taskSuccess === null ? "n/a" : `${(numbers.taskSuccess * 100).toFixed(1)}%`} of ended runs
Tool calls failed:   ${numbers.tools.failed} of ${numbers.tools.calls}; retries per run ${numbers.retriesPerRun?.toFixed(3) ?? "n/a"}
Where runs stopped:
${Object.entries(statuses).sort((a, b) => b[1] - a[1]).map(([s, n]) => `  ${String(n).padStart(4)}  ${s}`).join("\n")}
Handed over:         ${numbers.runs.handedOver.map((h) => `${h.code} ×${h.count}`).join(", ") || "none"}
Failed tools:        ${numbers.tools.byTool.filter((t) => t.failed).map((t) => `${t.name} ${JSON.stringify(t.codes)}`).join("; ") || "none"}
FHIR writes undone:  ${args.keep ? "kept (--keep)" : `${undone} runs`}
Saved ${file.replace(ROOT, "")}`);

await queue.close();
await db.close();
