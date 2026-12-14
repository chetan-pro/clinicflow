import { lookupTest } from "@clinicflow/tools/catalog";
import { draftUnknownTestRequest } from "@clinicflow/tools/messages";
import { checkPriorAuth } from "@clinicflow/tools/payer";
import { draftReportMessage, sendResultToOrderer } from "@clinicflow/tools/reports";
import type { Run } from "./run.ts";
import { approved, askDoctor, complete, end, findSender, handOver, next, propose, type StepFunction, wait, withKey } from "./step.ts";

// The steps that only a test order has. The steps it shares with a referral are in steps.ts.

export const look_up_test: StepFunction = async (run, services) => {
  const record = complete(run);
  if (record.kind !== "test_order") throw new Error("Only a test order has a test to look up");
  const { testNameAsWritten } = record;
  const test = await services.tool("lookup_test", { testNameAsWritten }, () => lookupTest(testNameAsWritten));
  if (!test.ok) return askDoctor(run, services, record, test.error.message, draftUnknownTestRequest(record));

  // The report goes back to this doctor, so they must be on record before anything is booked.
  const doctor = await findSender(services.fhir, record);
  if (!doctor.ok) return doctor.error.retryable ? doctor : handOver("SENDER_UNKNOWN", doctor.error.message);
  const { testCode, name, needsPriorAuth } = test.data;
  return next("check_eligibility", { test: { testCode, name, needsPriorAuth, doctorFhirId: doctor.data.fhirId } });
};

export const request_prior_auth: StepFunction = async (run, { payer, tool }) => {
  const { memberId, testCode } = approved(run, "prior_auth");
  const request = withKey(run, { memberId, testCode });
  const answer = await tool("check_prior_auth", request, () => checkPriorAuth(payer, request));
  if (!answer.ok) return answer;
  if (!answer.data.required) return next("find_slots");
  return afterPriorAuth(answer.data.status, { priorAuthId: answer.data.authId });
};

/** What the insurer's answer means for the run, at once or days later. */
export function afterPriorAuth(status: "approved" | "pending" | "denied", change: Partial<Run> = {}) {
  if (status === "approved") return next("find_slots", change);
  if (status === "pending") return wait("awaiting_prior_auth", change);
  return handOver("PRIOR_AUTH_DENIED", "The insurer did not approve this test", change);
}

export const propose_report: StepFunction = async (run, { fhir }) => {
  const reportId = run.reportId!;
  const draft = await draftReportMessage(fhir, reportId);
  if (!draft.ok) return draft;
  const { recipientFhirId: doctorFhirId, text } = draft.data;
  return propose(run, { kind: "send_report", reportId, doctorFhirId, text });
};

export const send_report: StepFunction = async (run, { fhir, messaging, tool }) => {
  const { reportId: diagnosticReportId, text } = approved(run, "send_report");
  const message = withKey(run, { diagnosticReportId, text });
  const sent = await tool("send_result_to_orderer", message, () => sendResultToOrderer(fhir, messaging, message));
  return sent.ok ? end("done", "REPORT_SENT", "The ordering doctor was told that the report is ready") : sent;
};
