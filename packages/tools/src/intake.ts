import { z } from "zod";

// An incoming note is read in two stages:
//   IntakeRecord          what the note says. The model writes null for anything the note leaves out.
//   CompleteIntakeRecord  the same record with every required detail present. Only this can be booked.

export const Urgency = z.enum(["routine", "soon", "urgent"]);
export const Specialty = z.enum(["cardiology", "dermatology", "orthopedics"]);

const Text = z.string().trim().min(1);
const Reason = Text.max(500);
const TimeWish = Text.max(200); // short on purpose: it is the only text from a note that a model with a tool gets to see
const BirthDate = z.iso.date(); // YYYY-MM-DD, and a real calendar date

const ExtractedPatient = z.object({
  givenName: Text.nullable(),
  familyName: Text.nullable(),
  birthDate: BirthDate.nullable(),
  phone: Text.nullable(),
  insuranceMemberId: Text.nullable(),
});

const ExtractedDoctor = z.object({
  name: Text.nullable(),
  clinic: Text.nullable(),
});

export const ReferralRecord = z.object({
  kind: z.literal("specialist_referral"),
  patient: ExtractedPatient,
  referringDoctor: ExtractedDoctor,
  specialty: Specialty.nullable(),
  reason: Reason.nullable(),
  urgency: Urgency,
  preferredLocation: Text.nullable(),
  timeWish: TimeWish.nullable(),
});

export const TestOrder = z.object({
  kind: z.literal("test_order"),
  patient: ExtractedPatient,
  orderingDoctor: ExtractedDoctor,
  testNameAsWritten: Text.nullable(),
  urgency: Urgency,
  homeCollectionRequested: z.boolean(),
  timeWish: TimeWish.nullable(),
});

export const IntakeRecord = z.discriminatedUnion("kind", [ReferralRecord, TestOrder]);
export type IntakeRecord = z.infer<typeof IntakeRecord>;

// Fields still nullable below (phone, insuranceMemberId, preferredLocation, timeWish) are optional details.

export const PatientRef = ExtractedPatient.extend({
  givenName: Text,
  familyName: Text,
  birthDate: BirthDate,
});
export type PatientRef = z.infer<typeof PatientRef>;

const Doctor = z.object({ name: Text, clinic: Text });

export const CompleteIntakeRecord = z.discriminatedUnion("kind", [
  ReferralRecord.extend({
    patient: PatientRef,
    referringDoctor: Doctor,
    specialty: Specialty,
    reason: Reason,
  }),
  TestOrder.extend({
    patient: PatientRef,
    orderingDoctor: Doctor,
    testNameAsWritten: Text,
  }),
]);
export type CompleteIntakeRecord = z.infer<typeof CompleteIntakeRecord>;

export type CompletenessCheck =
  | { complete: true; record: CompleteIntakeRecord }
  | { complete: false; missingFields: string[] };

/** Lists the required details that are null, for example ["patient.birthDate"]. */
export function checkComplete(record: IntakeRecord): CompletenessCheck {
  const result = CompleteIntakeRecord.safeParse(record);
  if (result.success) return { complete: true, record: result.data };
  // An IntakeRecord can only fail the stricter schema by having null in a required field.
  return { complete: false, missingFields: result.error.issues.map((issue) => issue.path.join(".")) };
}
