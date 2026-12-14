import assert from "node:assert/strict";
import { test } from "node:test";
import type { FhirClient, SearchParams } from "@clinicflow/tools/fhir";
import { findSlots } from "@clinicflow/tools/slots";

const answer = [
  { resourceType: "Slot", id: "s1", start: "2030-01-07T09:00:00+05:30", schedule: { reference: "Schedule/c1" } },
  { resourceType: "Schedule", id: "c1", actor: [{ reference: "Practitioner/d1" }, { reference: "Location/l1" }] },
  { resourceType: "Practitioner", id: "d1", name: [{ given: ["Asha"], family: "Kulkarni" }] },
  { resourceType: "Location", id: "l1", name: "ClinicFlow Kothrud" },
];

function fakeFhir(data: unknown[]) {
  const sent: SearchParams = [];
  const fhir: FhirClient = {
    search: async (_type, params) => {
      sent.push(...params);
      return { ok: true, data };
    },
  };
  return { fhir, valuesOf: (name: string) => sent.filter(([n]) => n === name).map(([, value]) => value) };
}

test("joins each slot with its doctor and place", async () => {
  const { fhir, valuesOf } = fakeFhir(answer);
  assert.deepEqual(await findSlots(fhir, { specialty: "cardiology", from: "2030-01-07", to: "2030-01-08" }), {
    ok: true,
    data: [{ slotId: "s1", start: "2030-01-07T09:00:00+05:30", practitioner: "Asha Kulkarni", location: "ClinicFlow Kothrud" }],
  });
  assert.deepEqual(valuesOf("status"), ["free"]);
  // Midnight in India is 18:30 the day before in UTC.
  assert.deepEqual(valuesOf("start"), ["ge2030-01-06T18:30:00.000Z", "le2030-01-08T23:59:59+05:30"]);
});

test("never asks for times that have passed", async () => {
  const before = Date.now();
  const { fhir, valuesOf } = fakeFhir(answer);
  await findSlots(fhir, { specialty: "cardiology", from: "2020-01-01", to: "2030-01-08" });
  assert.ok(Date.parse(valuesOf("start")[0]!.slice(2)) >= before);
});

test("says so when nothing is free", async () => {
  const { fhir } = fakeFhir([]);
  const result = await findSlots(fhir, { specialty: "cardiology", from: "2030-01-07", to: "2030-01-08", location: "Mumbai" });
  assert.deepEqual(result, {
    ok: false,
    error: { code: "NO_SLOTS", retryable: false, message: 'No free cardiology slots at "Mumbai" from 2030-01-07 to 2030-01-08' },
  });
});
