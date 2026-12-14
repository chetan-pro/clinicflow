import assert from "node:assert/strict";
import { test } from "node:test";
import { checkComplete, IntakeRecord } from "@clinicflow/tools/intake";

const referral = {
  kind: "specialist_referral",
  patient: {
    givenName: "Ravi",
    familyName: "Kumar",
    birthDate: "1980-04-12",
    phone: null,
    insuranceMemberId: null,
  },
  referringDoctor: { name: "Dr. Mehta", clinic: "City Clinic" },
  specialty: "cardiology",
  reason: "Chest pain on exertion",
  urgency: "routine",
  preferredLocation: null,
  timeWish: null,
};

const testOrder = {
  kind: "test_order",
  patient: referral.patient,
  orderingDoctor: referral.referringDoctor,
  testNameAsWritten: "lipid profile",
  urgency: "routine",
  homeCollectionRequested: true,
  timeWish: null,
};

const withPatient = (changes: object) => ({
  ...referral,
  patient: { ...referral.patient, ...changes },
});

test("a full referral and a full test order are complete, even without optional details", () => {
  for (const note of [referral, testOrder]) {
    assert.equal(checkComplete(IntakeRecord.parse(note)).complete, true);
  }
});

test("a missing birth date is accepted as null and reported as missing", () => {
  const record = IntakeRecord.parse(withPatient({ birthDate: null }));
  assert.deepEqual(checkComplete(record), {
    complete: false,
    missingFields: ["patient.birthDate"],
  });
});

test("every missing required detail is listed", () => {
  const empty = { givenName: null, familyName: null, birthDate: null, phone: null, insuranceMemberId: null };
  const noDoctor = { name: null, clinic: null };
  const patientFields = ["patient.givenName", "patient.familyName", "patient.birthDate"];

  const badReferral = { ...referral, patient: empty, referringDoctor: noDoctor, specialty: null, reason: null };
  assert.deepEqual(checkComplete(IntakeRecord.parse(badReferral)), {
    complete: false,
    missingFields: [...patientFields, "referringDoctor.name", "referringDoctor.clinic", "specialty", "reason"],
  });

  const badOrder = { ...testOrder, patient: empty, orderingDoctor: noDoctor, testNameAsWritten: null };
  assert.deepEqual(checkComplete(IntakeRecord.parse(badOrder)), {
    complete: false,
    missingFields: [...patientFields, "orderingDoctor.name", "orderingDoctor.clinic", "testNameAsWritten"],
  });
});

test("bad model output is rejected", () => {
  const { specialty: _, ...fieldLeftOut } = referral;
  const bad = {
    "impossible date": withPatient({ birthDate: "2023-02-30" }),
    "wrong date format": withPatient({ birthDate: "12/04/1980" }),
    "blank name": withPatient({ givenName: "  " }),
    "unsupported specialty": { ...referral, specialty: "neurology" },
    "unknown kind": { ...referral, kind: "prescription" },
    "field left out instead of null": fieldLeftOut,
  };
  for (const [name, output] of Object.entries(bad)) {
    assert.equal(IntakeRecord.safeParse(output).success, false, name);
  }
});

test("fields we did not ask for are dropped", () => {
  const record = IntakeRecord.parse({ ...referral, approved: true, sendTo: "someone@example.com" });
  assert.equal("approved" in record, false);
  assert.equal("sendTo" in record, false);
});
