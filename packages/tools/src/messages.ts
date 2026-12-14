import { z } from "zod";
import { notOnRecord } from "./doctors.ts";
import { escapeSearchValue, type FhirReader } from "./fhir.ts";
import { httpError, requestJson, type Service } from "./http.ts";
import type { IntakeRecord, TestOrder } from "./intake.ts";
import type { ToolResult } from "./result.ts";

const Contact = z.object({
  telecom: z.array(z.object({ system: z.string().optional(), value: z.string().optional() })).default([]),
});

type Outgoing = { recipientFhirId: string; text: string; idempotencyKey: string };
type Sent = ToolResult<{ messageId: string }>;

/** Sends an approved message to a patient, on the phone number in their FHIR record. */
export function sendMessage(fhir: FhirReader, messaging: Service, message: Outgoing): Promise<Sent> {
  return sendTo("patient", fhir, messaging, message);
}

/** Sends an approved request for missing details to a doctor, on the email in their FHIR record. */
export function requestMissingInfo(fhir: FhirReader, messaging: Service, message: Outgoing): Promise<Sent> {
  return sendTo("doctor", fhir, messaging, message);
}

/** The caller gives a FHIR ID, never a phone number or email. So an address written in a note can never be used. */
export async function sendTo(
  who: "patient" | "doctor",
  fhir: FhirReader,
  messaging: Service,
  message: Outgoing,
): Promise<Sent> {
  const [type, system] = who === "patient" ? ["Patient", "phone"] : ["Practitioner", "email"];
  const search = await fhir.search(type, [["_id", escapeSearchValue(message.recipientFhirId)]]);
  if (!search.ok) return search;
  const to = z.array(Contact).parse(search.data)[0]?.telecom.find((t) => t.system === system)?.value;
  if (!to) return notOnRecord(who);

  const res = await requestJson(`${messaging.baseUrl}/messages`, messaging.timeoutMs, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ to, text: message.text, idempotencyKey: message.idempotencyKey }),
  });
  if (!res.ok) return httpError("MESSAGING", res.status);
  return { ok: true, data: z.object({ messageId: z.string() }).parse(res.data) };
}

const FIELD_LABELS: Record<string, string> = {
  "patient.givenName": "the patient's first name",
  "patient.familyName": "the patient's family name",
  "patient.birthDate": "the patient's date of birth",
  "patient.insuranceMemberId": "the patient's insurance member ID",
  "referringDoctor.name": "your full name",
  "referringDoctor.clinic": "the name of your clinic",
  "orderingDoctor.name": "your full name",
  "orderingDoctor.clinic": "the name of your clinic",
  specialty: "which specialist the patient should see",
  reason: "the reason for the referral",
  testNameAsWritten: "which test you would like",
};

/**
 * Writes the request for missing details. The coordinator reviews this text, and what they approve is what is sent.
 * It is a fixed template, so no model is needed.
 */
export function draftMissingInfoRequest(record: IntakeRecord, missingFields: string[]): string {
  const [doctor, note] =
    record.kind === "specialist_referral" ? [record.referringDoctor, "referral"] : [record.orderingDoctor, "test order"];
  const details = missingFields.map((field) => {
    const label = FIELD_LABELS[field];
    if (!label) throw new Error(`No wording for the missing field "${field}"`);
    return `- ${label}`;
  });
  return letter(doctor.name, note, record.patient, ["Before we can book the visit, please send us:", ...details]);
}

/** Writes to the doctor when the test they ordered is not in the catalog. Also a fixed template. */
export function draftUnknownTestRequest(order: z.infer<typeof TestOrder>): string {
  return letter(order.orderingDoctor.name, "test order", order.patient, [
    `We could not find "${order.testNameAsWritten}" among the tests we offer.`,
    "Please check the name, or send one order for each test.",
  ]);
}

function letter(doctor: string | null, note: string, patient: IntakeRecord["patient"], lines: string[]): string {
  const name = [patient.givenName, patient.familyName].filter(Boolean).join(" ");
  const [first, ...rest] = lines;
  return [
    `Dear ${doctor ?? "doctor"},`,
    "",
    `Thank you for your ${note}${name ? ` for ${name}` : ""}. ${first}`,
    ...rest,
    "",
    "ClinicFlow front desk",
  ].join("\n");
}
