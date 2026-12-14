import assert from "node:assert/strict";
import { test } from "node:test";
import { findSendingDoctor } from "@clinicflow/tools/doctors";
import type { FhirClient } from "@clinicflow/tools/fhir";

const doctor = (id: string, given: string, family: string, clinic: string) => ({
  id,
  name: [{ given: [given], family }],
  address: [{ text: clinic }],
});
const onRecord = (...doctors: unknown[]): FhirClient => ({ search: async () => ({ ok: true, data: doctors }) });

const sameer = doctor("sameer", "Sameer", "Mehta", "City Clinic");
const find = async (fhir: FhirClient, name: string, clinic = "City Clinic") => {
  const result = await findSendingDoctor(fhir, { name, clinic });
  return result.ok ? result.data.fhirId : result.error.code;
};

test("finds the doctor from the name and clinic in the note", async () => {
  for (const name of ["Dr. Mehta", "Dr Sameer Mehta", "S. Mehta", "sameer mehta"]) {
    assert.equal(await find(onRecord(sameer), name), "sameer", name);
  }
  assert.equal(await find(onRecord(sameer), "Dr. Mehta", "city  clinic."), "sameer");
});

test("does not guess when the doctor is different or unclear", async () => {
  const missing = "RECIPIENT_NOT_ON_RECORD";
  assert.equal(await find(onRecord(sameer), "Dr. Asha Mehta"), missing);
  assert.equal(await find(onRecord(sameer), "Dr. Mehta", "Other Clinic"), missing);
  assert.equal(await find(onRecord(sameer), "Dr."), missing);
  assert.equal(await find(onRecord(), "Dr. Mehta"), missing);

  const two = onRecord(sameer, doctor("seema", "Seema", "Mehta", "City Clinic"));
  assert.equal(await find(two, "Dr. Mehta"), missing);
  assert.equal(await find(two, "Dr. Seema Mehta"), "seema");
});
