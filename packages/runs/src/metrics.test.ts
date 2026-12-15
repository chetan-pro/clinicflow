import assert from "node:assert/strict";
import { after, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { continueRun, type Engine } from "@clinicflow/agent/engine";
import type { IntakeRecord } from "@clinicflow/tools/intake";
import { clinic, NOW, service } from "../../agent/src/clinic.fixture.ts";
import { ALERTS, alertsFor, type Dashboard, dashboard } from "./metrics.ts";
import { addAuditEvent, createRun, createTables, decideRun, loadRun, saveRun } from "./store.ts";

const db = new PGlite();
await createTables(db);
after(() => db.close());

const referral: IntakeRecord = {
  kind: "specialist_referral",
  patient: { givenName: "Asha", familyName: "Bhosle", birthDate: "1991-01-01", phone: null, insuranceMemberId: null },
  referringDoctor: { name: "Dr. Mehta", clinic: "City Clinic" },
  specialty: "cardiology", reason: "Palpitations", urgency: "routine", preferredLocation: null, timeWish: null,
};

/** Moves a stored run on, saving each step as the worker does. The model reports its use, like a real one. */
async function drive(engine: Engine, id: string) {
  let stored = (await loadRun(db, id))!;
  const model = engine.connectModel("small", () => {});
  await continueRun(stored.run, {
    ...engine,
    connectModel: (_size, onCall) => ({
      answer: async (question) => {
        onCall({ model: "claude-haiku-5-5", inputTokens: 1000, outputTokens: 200, ms: 40 });
        return model.answer(question);
      },
    }),
    save: async (run, calls) => {
      stored = await saveRun(db, stored, run, calls);
    },
  });
}
const decide = async (id: string, decision: Parameters<typeof decideRun>[2]["decision"]) => {
  const { run } = (await loadRun(db, id))!;
  assert.ok((await decideRun(db, id, { proposalId: run.proposal!.id, by: "asha", at: NOW, decision })).ok);
};

test("the dashboard counts outcomes, edits, tool errors, retries, cost and judged messages from the audit log", async () => {
  const since = new Date(Date.now() - 60_000);
  const { engine } = clinic(referral);

  const edited = (await createRun(db, "note one")).id;
  await drive(engine, edited);
  await decide(edited, { action: "approve", text: "My own words" });
  await drive(engine, edited);
  await addAuditEvent(db, edited, { at: NOW.toISOString(), kind: "online_eval", name: "judge", result: "pass", details: {} });

  const rejected = (await createRun(db, "note two")).id;
  service.failures.push(503); // the insurer is down once, so check_eligibility is tried again
  await drive(engine, rejected);
  await decide(rejected, { action: "reject", reason: "Wrong doctor" });

  const d = await dashboard(db, since, new Date(Date.now() + 60_000));
  assert.deepEqual([d.runs.started, d.runs.ended, d.runs.done, d.taskSuccess], [2, 2, 1, 0.5]);
  assert.deepEqual(d.decisions, { total: 2, asIs: 0, edited: 1, rejected: 1, takenOver: 0 });
  const eligibility = d.tools.byTool.find((t) => t.name === "check_eligibility")!;
  assert.deepEqual([eligibility.calls, eligibility.failed, eligibility.codes], [3, 1, { PAYER_UNAVAILABLE: 1 }]);
  assert.equal(d.retriesPerRun, 0.5); // one retry over two runs
  const calls = d.cost.byModel[0]!.calls;
  assert.deepEqual(d.cost.byModel.map((m) => m.model), ["claude-haiku-5-5"]);
  assert.ok(Math.abs(d.cost.total! - calls * 0.0002) < 1e-12); // (1000 × 0.1 + 200 × 0.5) / 1,000,000 per call
  assert.deepEqual(d.messages, { judged: 1, passed: 1 });
  assert.equal(d.toFirstStop?.count, 2);
  assert.ok(d.perStep.some((s) => s.step === "extract" && s.p50 === 40 && s.tokens === 2400));

  const later = await dashboard(db, new Date(Date.now() + 60_000), new Date(Date.now() + 120_000));
  assert.deepEqual([later.runs.started, later.taskSuccess, later.cost.perRun, later.toFirstStop], [0, null, null, null]);
});

const base: Dashboard = {
  since: new Date(0), until: new Date(1),
  runs: { started: 50, ended: 50, done: 45, waiting: 0, handedOver: [] },
  taskSuccess: 0.9,
  decisions: { total: 0, asIs: 0, edited: 0, rejected: 0, takenOver: 0 },
  tools: { calls: 0, failed: 0, byTool: [] },
  retriesPerRun: 0, toFirstStop: null, perStep: [],
  cost: { total: 0.5, perRun: 0.01, byModel: [] },
  messages: { judged: 0, passed: 0 },
};

test("one alert per problem: a drop in task success, each failing tool once, cost over budget, weak messages", () => {
  assert.deepEqual(alertsFor(base, base), []);
  const now: Dashboard = {
    ...base,
    taskSuccess: 0.78,
    tools: { calls: 200, failed: 30, byTool: [
      { name: "find_slots", calls: 100, failed: 30, codes: { FHIR_UNAVAILABLE: 25, FHIR_REJECTED: 5 } },
      { name: "book_appointment", calls: 100, failed: 0, codes: {} },
    ] },
    cost: { total: 10, perRun: ALERTS.costPerRunUsd + 0.01, byModel: [] },
    messages: { judged: 10, passed: 8 },
  };
  assert.deepEqual(alertsFor(now, base).map((a) => a.key), ["task_success", "tool:find_slots", "cost", "messages"]);
  assert.match(alertsFor(now, base)[1]!.text, /find_slots failed 30 of 100 times \(FHIR_UNAVAILABLE ×25, FHIR_REJECTED ×5\)/);

  // Too few runs to tell: no alert, however bad it looks.
  const few: Dashboard = { ...now, runs: { ...now.runs, ended: ALERTS.minEndedRuns - 1 } };
  assert.ok(!alertsFor(few, base).some((a) => a.key === "task_success"));
});
