import assert from "node:assert/strict";
import { test } from "node:test";
import type { FhirClient, FhirReader } from "@clinicflow/tools/fhir";
import { createPatient, searchPatient } from "@clinicflow/tools/patients";

const patient = (id: string, given: string[], family: string, birthDate: string, phone?: string) => ({
  resourceType: "Patient",
  id,
  name: [{ given, family }],
  birthDate,
  ...(phone && { telecom: [{ system: "phone", value: phone }] }),
});

const returning = (...patients: unknown[]): FhirReader => ({ search: async () => ({ ok: true, data: patients }) });
const ravi = { givenName: "Ravi", familyName: "Kumar", birthDate: "1980-04-12", phone: null };

async function scores(fhir: FhirReader, wanted: Parameters<typeof searchPatient>[1]) {
  const result = await searchPatient(fhir, wanted);
  assert.ok(result.ok);
  return Object.fromEntries(result.data.map((c) => [c.fhirId, c.matchScore]));
}

test("two people with the same name and birth date score the same, until a phone tells them apart", async () => {
  const fhir = returning(
    patient("one", ["Ravi"], "Kumar", "1980-04-12", "+91 00000 00001"),
    patient("two", ["Ravi"], "Kumar", "1980-04-12", "+91 00000 00002"),
  );
  assert.deepEqual(await scores(fhir, ravi), { one: 1, two: 1 });
  assert.deepEqual(await scores(fhir, { ...ravi, phone: "00000-00002" }), { two: 1, one: 0.9 });
});

test("small differences lower the score but keep the patient in the list", async () => {
  const khan = returning(patient("khan", ["Mohammed"], "Khan", "1975-06-30"));
  const wanted = { givenName: "Mohammad", familyName: "Khan", birthDate: "1975-06-30", phone: null };
  assert.deepEqual(await scores(khan, wanted), { khan: 0.94 });
  assert.deepEqual(await scores(khan, { ...wanted, givenName: "Mohammed", birthDate: "1975-03-06" }), { khan: 0.6 });

  const patil = returning(patient("patil", ["Sunita", "Anil"], "Patil", "1958-01-15"));
  assert.deepEqual(await scores(patil, { givenName: "Sunita", familyName: "Patil", birthDate: "1958-01-15", phone: null }), { patil: 1 });
});

test("people who share only one detail are left out", async () => {
  const fhir = returning(
    patient("same-birthday", ["Asha"], "Bhosle", "1980-04-12"),
    patient("same-surname", ["Amit"], "Kumar", "1999-01-01"),
    { resourceType: "Patient", id: "empty-record" },
  );
  assert.deepEqual(await scores(fhir, ravi), {});
});

test("a failed search is reported, never shown as 'no patient found'", async () => {
  const error = { code: "FHIR_UNAVAILABLE", retryable: true, message: "down" };
  let calls = 0;
  const halfDown: FhirReader = { search: async () => (++calls === 1 ? { ok: true, data: [] } : { ok: false, error }) };
  assert.deepEqual(await searchPatient(halfDown, ravi), { ok: false, error });
});

/** Keeps patients in memory. `beforeSave` runs just before a save, to act out another request getting in first. */
function patientStore(...patients: any[]) {
  const store = { patients, beforeSave: () => {} };
  const fhir: FhirClient = {
    async search(_type, params) {
      const key = params.find(([name]) => name === "identifier")?.[1].split("|")[1];
      const hasKey = (p: any) => p.identifier?.some((i: any) => i.value === key);
      return { ok: true, data: key ? patients.filter(hasKey) : [...patients] };
    },
    async transaction([write]) {
      store.beforeSave();
      const key = (write!.resource as any).identifier[0].value;
      if (patients.some((p) => p.identifier?.some((i: any) => i.value === key))) {
        return { ok: false, error: { code: "FHIR_CONFLICT", retryable: false, message: "" } };
      }
      const id = `new-${patients.length + 1}`;
      patients.push({ ...write!.resource, id });
      return { ok: true, data: [id] };
    },
  };
  return { fhir, store };
}

const asha = { givenName: "Asha", familyName: "Bhosle", birthDate: "1991-01-01", phone: null, insuranceMemberId: null };

test("repeating a create request returns the same patient, not a duplicate error", async () => {
  const { fhir, store } = patientStore();
  const first = await createPatient(fhir, asha, "key-1");
  assert.deepEqual(first, { ok: true, data: { fhirId: "new-1" } });
  assert.deepEqual(await createPatient(fhir, asha, "key-1"), first);
  assert.equal(store.patients.length, 1);
});

test("if the same request wins a race a moment earlier, its patient is returned", async () => {
  const { fhir, store } = patientStore();
  store.beforeSave = () => {
    store.patients.push({ id: "winner", identifier: [{ value: "key-1" }] });
  };
  assert.deepEqual(await createPatient(fhir, asha, "key-1"), { ok: true, data: { fhirId: "winner" } });
});

test("refuses to create somebody who seems to be on record, even with another spelling and phone", async () => {
  const { fhir, store } = patientStore(patient("khan", ["Mohammed"], "Khan", "1975-06-30", "+91 00000 00005"));
  const khan = { ...asha, givenName: "Mohammad", familyName: "Khan", birthDate: "1975-06-30", phone: "+91 00000 00077" };
  const result = await createPatient(fhir, khan, "key-2");
  assert.equal(result.ok || result.error.code, "DUPLICATE");
  assert.equal(store.patients.length, 1);
});
