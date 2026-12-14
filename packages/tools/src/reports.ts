import { z } from "zod";
import { escapeSearchValue, type FhirReader } from "./fhir.ts";
import type { Service } from "./http.ts";
import { sendTo } from "./messages.ts";
import type { ToolResult } from "./result.ts";

const Reference = z.object({ reference: z.string() });
const Name = z.array(z.object({ given: z.array(z.string()).default([]), family: z.string().default("") })).min(1);
const Report = z.object({
  resourceType: z.literal("DiagnosticReport"),
  status: z.string(),
  subject: Reference.optional(),
  basedOn: z.array(Reference).default([]),
});
const Order = z.object({
  resourceType: z.literal("ServiceRequest"),
  id: z.string(),
  code: z.object({ text: z.string() }),
  subject: Reference,
  requester: Reference,
});
const Patient = z.object({ resourceType: z.literal("Patient"), id: z.string(), name: Name });
const Practitioner = z.object({ resourceType: z.literal("Practitioner"), id: z.string(), name: Name });
const ReportSearchResult = z.array(z.discriminatedUnion("resourceType", [Report, Order, Patient, Practitioner]));

// A corrected report must reach the doctor too. Anything else, such as "preliminary", may still change.
const FINISHED = new Set(["final", "amended", "corrected"]);

/** Finds the finished report for an order, or null while there is none. */
export async function findFinishedReport(
  fhir: FhirReader,
  serviceRequestId: string,
): Promise<ToolResult<{ reportId: string | null }>> {
  const search = await fhir.search("DiagnosticReport", [
    ["based-on", `ServiceRequest/${escapeSearchValue(serviceRequestId)}`],
    ["status", [...FINISHED].join(",")],
    ["_sort", "-_lastUpdated"], // if there are several, the newest
  ]);
  if (!search.ok) return search;
  const newest = z.array(z.object({ id: z.string() })).parse(search.data)[0];
  return { ok: true, data: { reportId: newest?.id ?? null } };
}

export type ReportMessage = { recipientFhirId: string; text: string };

/**
 * Checks that a report can be sent, works out who ordered it and drafts the message.
 * The message says that the report is ready. It never contains or explains the result.
 */
export async function draftReportMessage(
  fhir: FhirReader,
  diagnosticReportId: string,
): Promise<ToolResult<ReportMessage>> {
  const search = await fhir.search("DiagnosticReport", [
    ["_id", escapeSearchValue(diagnosticReportId)],
    ["_include", "DiagnosticReport:based-on"],
    ["_include:iterate", "ServiceRequest:subject"],
    ["_include:iterate", "ServiceRequest:requester"],
  ]);
  if (!search.ok) return search;

  const records = ReportSearchResult.parse(search.data);
  const report = records.find((r) => r.resourceType === "DiagnosticReport");
  if (!report) return refuse("REPORT_NOT_FOUND", "There is no such report");
  if (!FINISHED.has(report.status)) return refuse("REPORT_NOT_FINAL", `The report is still "${report.status}"`);

  const orders = records.filter((r) => r.resourceType === "ServiceRequest");
  const order = orders[0];
  // A report filed under the wrong order would send one patient's result to another patient's doctor.
  if (orders.length !== 1 || !order || report.subject?.reference !== order.subject.reference) {
    return refuse("REPORT_MISMATCH", "The report does not belong to exactly one order for the same patient");
  }

  const patient = records.find((r) => r.resourceType === "Patient" && `Patient/${r.id}` === order.subject.reference);
  const doctor = records.find(
    (r) => r.resourceType === "Practitioner" && `Practitioner/${r.id}` === order.requester.reference,
  );
  if (patient?.resourceType !== "Patient" || doctor?.resourceType !== "Practitioner") {
    return refuse("RECIPIENT_NOT_ON_RECORD", "The patient or the ordering doctor is not on record");
  }
  const fullName = (name: z.infer<typeof Name>) => [...name[0]!.given, name[0]!.family].join(" ");
  return {
    ok: true,
    data: {
      recipientFhirId: doctor.id,
      text: [
        `Dear Dr. ${fullName(doctor.name)},`,
        "",
        `The report you ordered for ${fullName(patient.name)} is ready: ${order.code.text}.`,
        `Report number: ${diagnosticReportId}`,
        "",
        "ClinicFlow front desk",
      ].join("\n"),
    },
  };
}

/**
 * Sends the approved message about a finished report to the doctor who ordered the test.
 * The caller can not choose the recipient. Everything is checked again, because approval can take days
 * and the report may have changed since.
 */
export async function sendResultToOrderer(
  fhir: FhirReader,
  messaging: Service,
  approved: { diagnosticReportId: string; text: string; idempotencyKey: string },
): Promise<ToolResult<{ messageId: string }>> {
  const current = await draftReportMessage(fhir, approved.diagnosticReportId);
  if (!current.ok) return current;
  return sendTo("doctor", fhir, messaging, {
    recipientFhirId: current.data.recipientFhirId,
    text: approved.text,
    idempotencyKey: approved.idempotencyKey,
  });
}

function refuse(code: string, message: string): ToolResult<never> {
  return { ok: false, error: { code, retryable: false, message } };
}
