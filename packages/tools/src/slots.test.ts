import assert from "node:assert/strict";
import { test } from "node:test";
import type { FhirReader, SearchParams } from "@clinicflow/tools/fhir";
import { findSlots, findTestSlots } from "@clinicflow/tools/slots";

const answer = [
  { resourceType: "Slot", id: "s1", start: "2030-01-07T09:00:00+05:30", schedule: { reference: "Schedule/c1" } },
  { resourceType: "Schedule", id: "c1", actor: [{ reference: "Practitioner/d1" }, { reference: "Location/l1" }] },
  { resourceType: "Practitioner", id: "d1", name: [{ given: ["Asha"], family: "Kulkarni" }] },
  { resourceType: "Location", id: "l1", name: "ClinicFlow Kothrud" },
];

function fakeFhir(data: unknown[]) {
  const sent: SearchParams = [];
  const fhir: FhirReader = {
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

test("a test gets the right kind of slot, and a home visit only if the catalog allows it", async () => {
  const days = { from: "2030-01-07", to: "2030-01-08" };
  const find = async (testCode: string, homeCollection: boolean) => {
    const { fhir, valuesOf } = fakeFhir(answer);
    const result = await findTestSlots(fhir, { testCode, homeCollection, ...days });
    return result.ok ? [valuesOf("service-type")[0], result.data[0]!.place] : result.error.code;
  };
  assert.deepEqual(await find("LIPID", false), ["lab", "ClinicFlow Kothrud"]);
  assert.deepEqual(await find("LIPID", true), ["home-collection", "Patient's home"]);
  assert.deepEqual(await find("MRI-KNEE", false), ["MRI-KNEE", "ClinicFlow Kothrud"]);
  assert.equal(await find("MRI-KNEE", true), "NO_HOME_COLLECTION");
  assert.equal(await find("MRI-BRAIN", false), "NOT_IN_CATALOG");
});

test("can keep only the slots at some hours, in clinic time whatever offset the server uses", async () => {
  const at = (id: string, start: string) => ({ ...answer[0], id, start });
  const { fhir, valuesOf } = fakeFhir([
    at("early", "2030-01-07T09:00:00+05:30"),
    at("first", "2030-01-07T15:00:00+05:30"),
    at("inUtc", "2030-01-07T10:30:00Z"), // 16:00 at the clinic
    at("late", "2030-01-07T16:30:00+05:30"),
    ...answer.slice(1),
  ]);
  const wanted = { from: "2030-01-07", to: "2030-01-08", specialty: "cardiology" as const };
  const found = await findSlots(fhir, { ...wanted, hours: { from: "15:00", to: "16:00" } });
  assert.deepEqual(found.ok && found.data.map((s) => s.slotId), ["first", "inUtc"]);
  assert.ok(Number(valuesOf("_count")[0]) > 5, "the first 5 may all be at the wrong time");

  const none = await findSlots(fhir, { ...wanted, hours: { from: "18:00", to: "20:00" } });
  assert.match(none.ok ? "" : none.error.message, /between 18:00 and 20:00/);
});

test("leaves out the slots other runs hold, and asks for more so enough are left", async () => {
  const at = (id: string, start: string) => ({ ...answer[0], id, start });
  const data = [at("s1", "2030-01-07T09:00:00+05:30"), at("s2", "2030-01-07T09:30:00+05:30"), ...answer.slice(1)];
  const wanted = { specialty: "cardiology" as const, from: "2030-01-07", to: "2030-01-08" };
  const { fhir, valuesOf } = fakeFhir(data);
  const found = await findSlots(fhir, wanted, new Set(["s1"]));
  assert.deepEqual(found.ok && found.data.map((s) => s.slotId), ["s2"]);
  assert.deepEqual(valuesOf("_count"), ["6"]);

  // When every free slot is held, they are offered anyway: booking checks again.
  const all = await findSlots(fakeFhir(data).fhir, wanted, new Set(["s1", "s2"]));
  assert.deepEqual(all.ok && all.data.map((s) => s.slotId), ["s1", "s2"]);
});
