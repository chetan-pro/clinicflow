import assert from "node:assert/strict";
import { test } from "node:test";
import { draftMessage, type Visit } from "@clinicflow/agent/draft";
import type { Model } from "@clinicflow/agent/model";

const visit: Visit = {
  patientGivenName: "Rahul", what: "HbA1c", start: "2026-12-23T09:00:00+05:30",
  place: "ClinicFlow Lab, Kothrud", practitioner: null,
};
const good = "Hello Rahul, your HbA1c is booked for Wednesday 23 December 2026 at 9:00 AM at ClinicFlow Lab, Kothrud.";

/** A model that gives these answers in order and remembers what it was asked. */
function fakeModel(...answers: string[]) {
  const asked: { instructions: string; input: string }[] = [];
  const model: Model = {
    async answer({ instructions, input }) {
      asked.push({ instructions, input });
      const text = JSON.stringify({ answer: answers.shift() });
      return { ok: true, data: { text, end: "complete", toolCalls: [], turn: [], inputTokens: 1, outputTokens: 1 } };
    },
  };
  return { model, asked };
}

test("the preparation text is added by code, word for word, and the model never sees it", async () => {
  const { model, asked } = fakeModel(good);
  const prep = "Do not eat for 8 hours.";
  const draft = await draftMessage(model, visit, prep);
  assert.deepEqual(draft, { ok: true, data: { text: `${good}\n\nHow to prepare: ${prep}` } });
  assert.equal(asked.length, 1);
  assert.doesNotMatch(asked[0]!.input, /eat/);
  assert.match(asked[0]!.input, /Wednesday 23 December 2026/);
});

test("a draft with a wrong, missing or invented detail is rejected", async () => {
  for (const [bad, problem] of [
    [good.replace("9:00", "10:00"), /must contain "9:00 AM"/],
    [good.replace(", Kothrud", ""), /must contain "ClinicFlow Lab, Kothrud"/],
    [`${good} Call 98765 to change it.`, /98765 is not in the visit details/],
    [`${good} See www.clinic.example.`, /must not contain a link/],
  ] as const) {
    const { model, asked } = fakeModel(bad, good);
    assert.deepEqual(await draftMessage(model, visit, null), { ok: true, data: { text: good } });
    assert.match(asked[1]!.instructions, problem);

    const stubborn = await draftMessage(fakeModel(bad, bad).model, visit, null);
    assert.equal(stubborn.ok || stubborn.error.code, "SCHEMA_INVALID");
  }
});
