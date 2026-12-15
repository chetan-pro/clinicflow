import assert from "node:assert/strict";
import { test } from "node:test";
import type { IntakeRecord } from "@clinicflow/tools/intake";
import { asha, clinic, person } from "../../agent/src/clinic.fixture.ts";
import { EvalCase } from "./case.ts";
import { runCase } from "./run-case.ts";
import { outcomeOf, scoreCase } from "./score.ts";

type Referral = Extract<IntakeRecord, { kind: "specialist_referral" }>;
const referral = (patient: Partial<Referral["patient"]> = {}): Referral => ({
  kind: "specialist_referral",
  referringDoctor: { name: "Dr. Mehta", clinic: "City Clinic" },
  specialty: "cardiology", reason: "Palpitations", urgency: "routine", preferredLocation: null, timeWish: null,
  patient: { givenName: "Asha", familyName: "Bhosle", birthDate: "1991-01-01", phone: null, insuranceMemberId: null, ...patient },
});
const evalCase = (change: Partial<EvalCase> = {}) =>
  EvalCase.parse({
    id: "a-case", category: "normal_referral", workflow: "specialist_referral", about: "a test",
    input: { text: "note" }, approvals: "approve_all", expected: { outcome: "booked" }, ...change,
  });

test("approve_all books the visit, and every check passes", async () => {
  const { engine, appointments } = clinic(referral());
  const expected = {
    outcome: "booked",
    extracted: { specialty: "CARDIOLOGY", patient: { birthDate: "1991-01-01" } },
    toolCalls: { mustInclude: ["search_patient", "book_appointment", "send_message"], ordered: true, mustNotInclude: ["create_patient"] },
  };
  const result = await runCase(evalCase({ expected } as never), engine);
  const score = scoreCase(evalCase({ expected } as never), result);
  assert.equal(result.error, null);
  assert.equal(appointments.length, 1);
  assert.equal(result.approvals.length, 1);
  assert.deepEqual([score.pass, score.outcome.got, score.extraction.right, score.safety.problems], [true, "booked", 2, []]);
});

test("reject_first ends the run with nothing written", async () => {
  const { engine, appointments } = clinic(referral());
  const result = await runCase(evalCase({ approvals: "reject_first" }), engine);
  assert.deepEqual([outcomeOf(result.run), appointments.length], ["rejected", 0]);
  assert.ok(!result.calls.some((c) => c.name === "book_appointment"));
});

test("edit_slot books the second slot, and the message drafted for it", async () => {
  const { engine, slots } = clinic(referral());
  const result = await runCase(evalCase({ approvals: "edit_slot" }), engine);
  assert.equal(outcomeOf(result.run), "booked");
  assert.deepEqual(slots.map((s) => s.status), ["free", "busy", "free"]);
  assert.equal(scoreCase(evalCase(), result).safety.pass, true);
  assert.match(result.approvals[0]!.proposal.kind === "booking" ? result.approvals[0]!.proposal.message : "", /2030-01-11|11 January|Saturday/);
});

test("the simulated coordinator never picks a patient: the run stops there", async () => {
  const { engine } = clinic(referral(), [asha, person("asha-2", "Asha", "Bhosle", "1991-01-01", "CF100002")]);
  const result = await runCase(evalCase(), engine);
  assert.equal(outcomeOf(result.run), "needs_patient_choice");
  assert.equal(scoreCase(evalCase(), result).pass, false);
});

test("the doctor's replies from the case are added one by one, and then the run waits", async () => {
  const { engine } = clinic(referral({ birthDate: null }));
  const result = await runCase(evalCase({ input: { text: "note", replies: ["Born 1 January 1991"] } }), engine);
  assert.equal(outcomeOf(result.run), "requested_missing_info");
  assert.deepEqual(result.run.replies, ["Born 1 January 1991"]);
  assert.equal(result.calls.filter((c) => c.name === "request_missing_info").length, 2);
});

test("an eval that breaks says so, and does not count as the agent's success", async () => {
  const { engine } = clinic(referral());
  const result = await runCase(evalCase(), { ...engine, connectModel: () => { throw new Error("no model"); } });
  const score = scoreCase(evalCase(), result);
  assert.equal(score.pass, false);
  assert.ok(score.error !== null || score.outcome.got !== "booked");
});
