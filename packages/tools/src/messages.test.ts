import assert from "node:assert/strict";
import { test } from "node:test";
import { checkComplete, IntakeRecord } from "@clinicflow/tools/intake";
import { draftMissingInfoRequest } from "@clinicflow/tools/messages";

const patient = { givenName: null, familyName: null, birthDate: null, phone: null, insuranceMemberId: null };
const doctor = { name: null, clinic: null };
const emptyReferral = IntakeRecord.parse({
  kind: "specialist_referral", patient, referringDoctor: doctor, specialty: null, reason: null, urgency: "routine", preferredLocation: null, timeWish: null,
});
const emptyOrder = IntakeRecord.parse({
  kind: "test_order", patient, orderingDoctor: doctor, testNameAsWritten: null, urgency: "routine", homeCollectionRequested: false, timeWish: null,
});

test("asks the doctor for exactly what is missing", () => {
  const record = IntakeRecord.parse({
    ...emptyReferral,
    patient: { ...patient, givenName: "Ravi", familyName: "Kumar" },
    referringDoctor: { name: "Dr. Mehta", clinic: "City Clinic" },
  });
  assert.equal(
    draftMissingInfoRequest(record, ["patient.birthDate"]),
    [
      "Dear Dr. Mehta,",
      "",
      "Thank you for your referral for Ravi Kumar. Before we can book the visit, please send us:",
      "- the patient's date of birth",
      "",
      "ClinicFlow front desk",
    ].join("\n"),
  );
});

test("every field that can be missing has wording", () => {
  for (const record of [emptyReferral, emptyOrder]) {
    const check = checkComplete(record);
    assert.ok(!check.complete);
    const lines = draftMissingInfoRequest(record, check.missingFields).split("\n").filter((l) => l.startsWith("- "));
    assert.equal(lines.length, check.missingFields.length);
  }
});
