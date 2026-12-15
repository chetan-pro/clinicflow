import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { Model } from "@clinicflow/agent/model";
import { type Run, startRun } from "@clinicflow/agent/run";
import { says } from "../../agent/src/clinic.fixture.ts";
import { judgeSent, justSent, sampled } from "./online.ts";

test("about one run in ten is sampled, always the same ones", () => {
  const ids = Array.from({ length: 10_000 }, () => randomUUID());
  const share = ids.filter((id) => sampled(id)).length / ids.length;
  assert.ok(share > 0.09 && share < 0.11, `sampled ${share}`);
  assert.ok(ids.every((id) => sampled(id) === sampled(id)));
});

const slot = { slotId: "s1", start: "2030-01-10T09:00:00+05:30", place: "Baner", practitioner: "Rao", atHome: false };
const booked: Run = {
  ...startRun("r1", "note"),
  record: {
    kind: "specialist_referral", specialty: "cardiology", reason: "x", urgency: "routine", preferredLocation: null, timeWish: null,
    referringDoctor: { name: "Dr. Mehta", clinic: "City Clinic" },
    patient: { givenName: "Asha", familyName: "Bhosle", birthDate: "1991-01-01", phone: null, insuranceMemberId: null },
  },
  approved: { id: 1, kind: "booking", patient: { fhirId: "p1", name: "Asha Bhosle" }, slot, otherSlots: [], message: "See you", remarks: [] },
  booking: { appointmentId: "a1", serviceRequestId: null, visitStart: slot.start },
};

test("only the save that sent the patient's message is judged", () => {
  const sent = { ...booked, history: [{ at: "", kind: "step" as const, event: "send_message", result: "ok" }] };
  assert.equal(justSent(booked, sent), true);
  assert.equal(justSent(sent, sent), false); // already judged at the save that sent it
  const failed = { ...booked, history: [{ at: "", kind: "step" as const, event: "send_message", result: "MESSAGING_UNAVAILABLE" }] };
  assert.equal(justSent(booked, failed), false);
});

test("the verdict becomes an audit event; a judge that fails gives its error code, not a fail", async () => {
  const judge = (answer: ReturnType<Model["answer"]>): { model: Model; name: string } => ({ model: { answer: () => answer }, name: "judge-model" });
  const good = { accuracy: 5, tone: 4, medicalAdvice: false, problems: [] };
  const now = new Date("2030-01-07T20:00:00Z");
  assert.deepEqual(await judgeSent(judge(Promise.resolve(says(good))), booked, now), {
    at: now.toISOString(), kind: "online_eval", name: "judge-model", result: "pass", details: good,
  });
  assert.equal((await judgeSent(judge(Promise.resolve(says({ ...good, tone: 2 }))), booked, now))?.result, "fail");
  const down = Promise.resolve({ ok: false as const, error: { code: "MODEL_UNAVAILABLE", retryable: true, message: "down" } });
  assert.equal((await judgeSent(judge(down), booked, now))?.result, "MODEL_UNAVAILABLE");
  assert.equal(await judgeSent(judge(Promise.resolve(says(good))), startRun("r2", "note"), now), null);
});
