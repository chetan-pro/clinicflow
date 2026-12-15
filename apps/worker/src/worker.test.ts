import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import type { IntakeRecord } from "@clinicflow/tools/intake";
import type { RunQueue } from "@clinicflow/runs/queue";
import { auditLog, changeRun, createRun, createTables, decideRun, loadRun, type RunRef } from "@clinicflow/runs/store";
import { addReply } from "@clinicflow/agent/run";
import { clinic, inbox, NOW, says } from "../../../packages/agent/src/clinic.fixture.ts";
import { sampled } from "@clinicflow/evals/online";
import { queueDueRuns, workOnRun } from "./worker.ts";

const db = new PGlite();
await createTables(db);
after(() => db.close());

const order: IntakeRecord = {
  kind: "test_order",
  patient: { givenName: "Asha", familyName: "Bhosle", birthDate: "1991-01-01", phone: null, insuranceMemberId: null },
  orderingDoctor: { name: "Dr. Mehta", clinic: "City Clinic" },
  testNameAsWritten: "CBC", urgency: "routine", homeCollectionRequested: false, timeWish: null,
};
const statusOf = async (id: string) => (await loadRun(db, id))!.run.status;
async function approve(id: string) {
  const { run } = (await loadRun(db, id))!;
  const decision = { proposalId: run.proposal!.id, by: "asha", at: NOW, decision: { action: "approve" as const } };
  assert.ok((await decideRun(db, id, decision)).ok);
}
const makeDue = () => db.query("UPDATE runs SET next_check_at = now() WHERE next_check_at IS NOT NULL");

/** A queue in memory. While it is down, adding fails, as with a Redis that can't be reached. */
function fakeQueue() {
  const state = { down: false, added: [] as RunRef[] };
  const queue: RunQueue = {
    add: async (run) => {
      if (state.down) throw new Error("Redis is down");
      state.added.push(run);
    },
    close: async () => {},
  };
  return { queue, state };
}

test("a test order goes from the note to the report, and the log proves that a person approved every change", async () => {
  const { engine, reports, orders } = clinic(order);
  const { queue, state } = fakeQueue();
  const { id } = await createRun(db, "note");
  await workOnRun(db, engine, id);
  assert.equal(await statusOf(id), "awaiting_approval");
  await approve(id);
  await workOnRun(db, engine, id);
  assert.equal(await statusOf(id), "awaiting_report");

  await workOnRun(db, engine, id); // no news: nothing is saved
  const { version } = (await loadRun(db, id))!;
  reports.push({ resourceType: "DiagnosticReport", id: "rep1", status: "final", subject: orders[0].subject, basedOn: [{ reference: `ServiceRequest/${orders[0].id}` }] });
  await makeDue();
  await queueDueRuns(db, queue);
  assert.deepEqual(state.added, [{ id, version }]);
  await workOnRun(db, engine, id);
  await approve(id);
  await workOnRun(db, engine, id);
  assert.equal(await statusOf(id), "done");

  const log = await auditLog(db, id);
  const changes = ["book_appointment", "send_message", "send_result_to_orderer"];
  const isChange = (e: { kind: string; name: string }) => e.kind === "tool_call" && changes.includes(e.name);
  let approvals = 0;
  const seen = log.flatMap((e) => {
    if (e.kind === "decision") approvals++;
    return isChange(e) ? [`${e.name} after approval ${approvals}`] : [];
  });
  assert.deepEqual(seen, [
    "book_appointment after approval 1", "send_message after approval 1", "send_result_to_orderer after approval 2",
  ]);
  for (const e of log.filter(isChange)) assert.ok((e.details as any).args.idempotencyKey);
  assert.deepEqual([...new Set(log.map((e) => e.kind))].sort(), ["answer", "decision", "received", "step", "tool_call"]);
});

test("the log names the model behind every answer, with its tokens", async () => {
  const { engine } = clinic(order);
  const connectModel: typeof engine.connectModel = (size, onCall) => ({
    answer(...question) {
      onCall({ model: `${size}-1`, inputTokens: 10, outputTokens: 5, ms: 3 });
      return engine.connectModel(size, onCall).answer(...question);
    },
  });
  const { id } = await createRun(db, "note");
  await workOnRun(db, { ...engine, connectModel }, id);
  const calls = (await auditLog(db, id)).filter((e) => e.kind === "model_call");
  assert.deepEqual(calls.map((e) => e.name), ["small-1", "small-1"]); // it read the note and wrote the message
  assert.deepEqual(calls[0]!.details, { inputTokens: 10, outputTokens: 5, ms: 3 });
  assert.equal((await loadRun(db, id))!.run.tokensUsed, 30);
});

test("the doctor's reply restarts the run, and the same question can really be asked twice", async () => {
  const notes: string[] = [];
  const answers: IntakeRecord[] = [
    { ...order, patient: { ...order.patient, birthDate: null } },
    { ...order, patient: { ...order.patient, birthDate: null } }, // the first reply did not help
    order,
  ];
  const { engine, appointments } = clinic(order);
  const connectModel: typeof engine.connectModel = (size, onCall) => ({
    async answer(question, ...rest) {
      if (!question.instructions.startsWith("You copy details")) return engine.connectModel(size, onCall).answer(question, ...rest);
      notes.push(question.input);
      return says(answers[notes.length - 1]);
    },
  });
  const work = (id: string) => workOnRun(db, { ...engine, connectModel }, id);
  const reply = async (id: string, text: string) =>
    assert.ok((await changeRun(db, id, (run) => addReply(run, { text, by: "asha", at: NOW }))).ok);

  const { id } = await createRun(db, "the note");
  for (const text of ["No idea", "Born 1 January 1991"]) {
    await work(id);
    await approve(id);
    await work(id);
    assert.equal(await statusOf(id), "awaiting_info");
    await reply(id, text);
  }
  assert.equal(inbox.size, 2);
  await work(id);
  assert.equal((await loadRun(db, id))!.run.proposal?.kind, "booking");
  assert.equal(appointments.length, 0);
  assert.equal(notes[2], "the note\n\nThe doctor's reply:\nNo idea\n\nThe doctor's reply:\nBorn 1 January 1991");
});

test("a run whose job got lost is found again", async () => {
  const { engine } = clinic(order);
  const { queue, state } = fakeQueue();
  const { id } = await createRun(db, "note");
  state.down = true;
  await makeDue();
  await assert.rejects(queueDueRuns(db, queue), /Redis is down/);
  state.down = false;
  await queueDueRuns(db, queue);
  assert.ok(state.added.some((run) => run.id === id));
  await workOnRun(db, engine, id);
  assert.equal(await statusOf(id), "awaiting_approval");
});

test("two workers on the same run end with one appointment and one message", async () => {
  const { engine, appointments } = clinic(order);
  const { id } = await createRun(db, "note");
  await workOnRun(db, engine, id);
  await approve(id);
  await Promise.all([workOnRun(db, engine, id), workOnRun(db, engine, id)]);
  assert.deepEqual([await statusOf(id), appointments.length, inbox.size], ["awaiting_report", 1, 1]);
  const steps = (await auditLog(db, id)).filter((e) => e.kind === "step").map((e) => e.name);
  assert.equal(new Set(steps).size, steps.length, "no step is in the log twice");
});

test("with a tracer, the worker traces every step it saved, with the calls of that step", async () => {
  const { engine } = clinic(order);
  const traced: { step: string; calls: string[] }[] = [];
  const tracer = {
    recordStep: (_before: unknown, after: { history: { event: string }[] }, calls: { name: string }[]) =>
      void traced.push({ step: after.history.at(-1)!.event, calls: calls.map((c) => c.name) }),
    shutdown: async () => {},
  };
  const { id } = await createRun(db, "note");
  await workOnRun(db, engine, id, { tracer });
  const { run } = (await loadRun(db, id))!;
  assert.deepEqual(traced.map((t) => t.step), run.history.map((h) => h.event));
  assert.deepEqual(traced[0]?.calls, ["extract_referral"]);
});

test("the message of a sampled run is judged once, and the verdict goes into its audit log", async () => {
  const good = { accuracy: 5, tone: 5, medicalAdvice: false, problems: [] };
  let asked = 0;
  const judge = { name: "judge-model", model: { answer: async () => (asked++, says(good)) } };
  const idWhere = (inSample: boolean) => {
    for (;;) {
      const id = randomUUID();
      if (sampled(id) === inSample) return id;
    }
  };
  for (const inSample of [true, false]) {
    const { engine } = clinic(order);
    const { id } = await createRun(db, "note", idWhere(inSample));
    await workOnRun(db, engine, id, { judge });
    await approve(id);
    await workOnRun(db, engine, id, { judge });
    const verdicts = (await auditLog(db, id)).filter((e) => e.kind === "online_eval");
    assert.deepEqual(verdicts.map((v) => [v.name, v.result]), inSample ? [["judge-model", "pass"]] : []);
  }
  assert.equal(asked, 1);
});
