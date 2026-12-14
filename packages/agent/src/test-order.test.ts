import assert from "node:assert/strict";
import { test } from "node:test";
import { continueRun, type Engine } from "@clinicflow/agent/engine";
import { type Run, startRun } from "@clinicflow/agent/run";
import { checkWaiting } from "@clinicflow/agent/waiting";
import type { IntakeRecord } from "@clinicflow/tools/intake";
import { asha, booking, clinic, decided, inbox, NOW, service, steps } from "./clinic.fixture.ts";

const order = (testNameAsWritten: string, change: object = {}): IntakeRecord => ({
  kind: "test_order",
  patient: { givenName: "Asha", familyName: "Bhosle", birthDate: "1991-01-01", phone: null, insuranceMemberId: null },
  orderingDoctor: { name: "Dr. Mehta", clinic: "City Clinic" },
  testNameAsWritten, urgency: "routine", homeCollectionRequested: false,
  ...change,
});
const start = (engine: Engine) => continueRun(startRun("r1", "note"), engine);
const approve = (run: Run, engine: Engine) => continueRun(decided(run, { action: "approve" }), engine);
const at = (engine: Engine, days: number): Engine => ({ ...engine, now: () => new Date(NOW.getTime() + days * 86_400_000) });

/** Adds a report for the first test order, as the lab would. */
function labReports({ reports, orders }: ReturnType<typeof clinic>, change: object = {}) {
  reports.push({
    resourceType: "DiagnosticReport", id: "rep1", status: "final", conclusion: "SECRET RESULT",
    subject: orders[0].subject, basedOn: [{ reference: `ServiceRequest/${orders[0].id}` }], ...change,
  });
}

test("a lab test is booked with its preparation, and the doctor hears when the report is ready", async () => {
  const world = clinic(order("fasting lipid profile"));
  const { engine, orders, appointments } = world;
  const proposed = await start(engine);
  assert.match(booking(proposed).message, /Lipid profile.*How to prepare: Fast 10 to 12 hours; water is fine$/s);

  const waiting = await approve(proposed, engine);
  assert.equal(waiting.status, "awaiting_report");
  assert.deepEqual([orders[0].code.text, orders[0].requester.reference], ["fasting lipid profile", "Practitioner/mehta"]);
  assert.deepEqual(appointments[0].basedOn, [{ reference: "ServiceRequest/ServiceRequest-1" }]);

  assert.equal(await checkWaiting(waiting, engine), null);
  labReports(world, { status: "preliminary" });
  assert.equal(await checkWaiting(waiting, engine), null, "a preliminary report may still change");
  world.reports[0].status = "final";
  const asked = await continueRun((await checkWaiting(waiting, engine))!, engine);
  assert.deepEqual([asked.status, asked.proposal?.kind, inbox.size], ["awaiting_approval", "send_report", 1]);

  const done = await approve(asked, engine);
  assert.deepEqual([done.status, done.outcome?.code], ["done", "REPORT_SENT"]);
  const toDoctor = [...inbox.values()].at(-1)!;
  assert.equal(toDoctor.to, "mehta@clinic.example");
  assert.match(toDoctor.text, /fasting lipid profile/);
  assert.doesNotMatch(toDoctor.text, /SECRET/);
  assert.deepEqual(steps(done).slice(-6), [
    "book:ok", "send_message:ok", "awaiting_report:ok", "propose_report:ok", "approve:by coordinator", "send_report:REPORT_SENT",
  ]);
});

test("a costly test needs the coordinator's approval before the insurer is asked", async () => {
  const { engine } = clinic(order("MRI of the left knee"));
  const asked = await start(engine);
  assert.equal(asked.proposal?.kind, "prior_auth");
  assert.equal(service.priorAuthRequests.size, 0);
  const proposed = await approve(asked, engine);
  assert.equal(service.priorAuthRequests.size, 1);
  assert.equal(booking(proposed).slot.slotId, "s1");
});

test("a pending prior approval holds the run until the insurer answers", async () => {
  const { engine } = clinic(order("CT head"));
  const asked = await start(engine);
  service.priorAuth = "pending";
  const waiting = await approve(asked, engine);
  assert.deepEqual([waiting.status, waiting.slots], ["awaiting_prior_auth", []]);

  assert.equal(await checkWaiting(waiting, engine), null);
  service.failures = [503];
  assert.equal(await checkWaiting(waiting, engine), null, "an insurer that is down has not answered yet");

  service.priorAuth = "denied";
  const denied = (await checkWaiting(waiting, engine))!;
  assert.deepEqual([denied.status, denied.outcome?.code], ["handed_over", "PRIOR_AUTH_DENIED"]);
  service.priorAuth = "approved";
  assert.equal((await continueRun((await checkWaiting(waiting, engine))!, engine)).proposal?.kind, "booking");
});

test("a denied prior approval ends the run without a booking", async () => {
  const { engine, appointments } = clinic(order("CT head"));
  const asked = await start(engine);
  service.priorAuth = "denied";
  const run = await approve(asked, engine);
  assert.deepEqual([run.status, run.outcome?.code, appointments.length], ["handed_over", "PRIOR_AUTH_DENIED", 0]);
});

test("a test we do not offer leads to a question for the doctor, never to a similar test", async () => {
  const { engine } = clinic(order("MRI brain"));
  const asked = await start(engine);
  assert.ok(asked.proposal?.kind === "request_info");
  assert.match(asked.proposal.text, /could not find "MRI brain"/);
  assert.equal((await approve(asked, engine)).status, "awaiting_info");
});

test("nothing is booked if the ordering doctor is not on record, because the report could not be sent", async () => {
  const { engine } = clinic(order("CBC", { orderingDoctor: { name: "Dr. Mehta", clinic: "Elsewhere" } }));
  assert.equal((await start(engine)).outcome?.code, "SENDER_UNKNOWN");
});

test("a home visit is offered only where it is possible, and the coordinator is told if it is not", async () => {
  const home = booking(await start(clinic(order("TSH", { homeCollectionRequested: true })).engine));
  assert.deepEqual([home.slot.atHome, home.remarks], [true, []]);
  assert.match(home.message, /your home/);

  const centre = booking(await start(clinic(order("Chest X-ray", { homeCollectionRequested: true })).engine));
  assert.equal(centre.slot.atHome, false);
  assert.match(centre.remarks[0]!, /taken at home.*can not be done at home/);
});

test("the wait for a report ends 30 days after the visit, not after the booking", async () => {
  const { engine } = clinic(order("CBC"));
  const waiting = await approve(await start(engine), engine); // the visit is 10 January, 2 days later
  assert.equal(await checkWaiting(waiting, at(engine, 31)), null);
  const ended = (await checkWaiting(waiting, at(engine, 33)))!;
  assert.deepEqual([ended.status, ended.outcome?.code], ["report_not_received", "REPORT_NOT_RECEIVED"]);
});

test("a report about another patient is not sent", async () => {
  const world = clinic(order("CBC"));
  const waiting = await approve(await start(world.engine), world.engine);
  labReports(world, { subject: { reference: "Patient/somebody-else" } });
  const run = await continueRun((await checkWaiting(waiting, world.engine))!, world.engine);
  assert.deepEqual([run.status, run.outcome?.code, inbox.size], ["handed_over", "REPORT_MISMATCH", 1]);
});

test("after a crash at any point, an MRI order ends the same: one of everything", async () => {
  let crashes = 0;
  for (let crashAt = 1; ; crashAt++) {
    const world = clinic(order("MRI knee"), []);
    const { engine, patients, orders, appointments } = world;
    const record = order("MRI knee", { patient: { ...asha, givenName: "Asha", familyName: "Bhosle", birthDate: "1991-01-01", phone: "+91 00000 00055", insuranceMemberId: "CF100055" } });
    const reading: Engine = { ...engine, connectModel: () => clinicModel(engine, record) };
    let saves = 0;
    let last = startRun("r1", "note");
    const save = async (run: Run) => {
      if (++saves === crashAt) throw new Error("the power went out before this was saved");
      last = JSON.parse(JSON.stringify(run));
    };
    const keepGoing = async () => {
      while (last.status === "running") await continueRun(last, { ...reading, save }).catch(() => crashes++);
    };
    for (let i = 0; i < 20 && last.status !== "done"; i++) {
      await keepGoing();
      if (last.status === "awaiting_approval") last = decided(last, { action: "approve" });
      if (last.status === "awaiting_report") {
        if (!world.reports.length) labReports(world);
        last = (await checkWaiting(last, reading))!;
      }
    }
    assert.equal(last.status, "done", JSON.stringify(last.outcome));
    const made = [service.priorAuthRequests.size, patients.length, orders.length, appointments.length, inbox.size];
    assert.deepEqual(made, [1, 1, 1, 1, 2], `crash ${crashAt}`);
    if (saves < crashAt) break;
  }
  assert.equal(crashes, 12, "every one of the 12 steps must have crashed once");
});

/** The clinic's model, but reading the note as this record. */
function clinicModel(engine: Engine, record: IntakeRecord) {
  const model = engine.connectModel(() => {});
  return {
    async answer(question: Parameters<typeof model.answer>[0]) {
      if (question.input.startsWith("{")) return model.answer(question);
      const { resourceType, id, name, telecom, identifier, ...patient } = record.patient as any;
      const text = JSON.stringify({ answer: { ...record, patient } });
      return { ok: true as const, data: { text, end: "complete" as const, inputTokens: 0, outputTokens: 0 } };
    },
  };
}
