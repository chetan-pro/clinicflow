import { createHash } from "node:crypto";
import type { IntakeRecord } from "@clinicflow/tools/intake";
import type { PatientCandidate } from "@clinicflow/tools/patients";
import type { ToolResult } from "@clinicflow/tools/result";
import type { FreeSlot } from "@clinicflow/tools/slots";

export type Step =
  | "extract"
  | "match_patient"
  | "check_eligibility"
  | "find_slots"
  | "propose"
  // Steps below change data or contact somebody. They only use run.approved.
  | "request_info"
  | "create_patient"
  | "book"
  | "send_message";

export type Status = "running" | "awaiting_approval" | "awaiting_info" | "handed_over" | "rejected" | "done";

/** What the coordinator is asked to decide. */
export type Proposal = { id: number } & (
  | { kind: "pick_patient"; candidates: PatientCandidate[] }
  | { kind: "request_info"; doctorFhirId: string; text: string }
  | {
      kind: "booking";
      patient: { fhirId: string | null; name: string }; // null: a new record will be created
      slot: FreeSlot;
      otherSlots: FreeSlot[];
      message: string;
      remarks: string[];
    }
);

/**
 * Everything known about one referral. It is plain data with no functions or connections, so it can be saved after
 * every step and picked up later by another process.
 */
export type Run = {
  id: string;
  text: string;
  status: Status;
  step: Step; // the next step to do while the status is "running"
  record: IntakeRecord | null;
  patient: { fhirId: string | null; name: string; insuranceMemberId: string | null } | null;
  slots: FreeSlot[]; // the first one is the one to propose
  remarks: string[]; // things the coordinator should know
  proposals: number; // how many were made so far
  proposal: Proposal | null; // waiting for a decision
  approved: Proposal | null; // exactly what the coordinator approved
  appointmentId: string | null;
  outcome: { code: string; message: string } | null; // why the run stopped
  stepsSinceDecision: number;
  tokensUsed: number;
  history: { at: string; event: string; result: string }[];
};

export function startRun(id: string, text: string): Run {
  return {
    id,
    text,
    status: "running",
    step: "extract",
    record: null,
    patient: null,
    slots: [],
    remarks: [],
    proposals: 0,
    proposal: null,
    approved: null,
    appointmentId: null,
    outcome: null,
    stepsSinceDecision: 0,
    tokensUsed: 0,
    history: [],
  };
}

export type Decision =
  | { action: "approve"; text?: string } // text replaces the drafted message
  | { action: "change_slot"; slotId: string }
  | { action: "pick_patient"; fhirId: string | null } // null: none of them, this is a new patient
  | { action: "reject"; reason: string }
  | { action: "take_over" };

/** Applies the coordinator's decision. It only changes the run; the actions happen when the run continues. */
export function decide(
  run: Run,
  answer: { proposalId: number; by: string; at: Date; decision: Decision },
): ToolResult<Run> {
  const { decision } = answer;
  const { proposal } = run;
  // The proposal may have changed or been decided since the coordinator opened the page.
  if (run.status !== "awaiting_approval" || proposal?.id !== answer.proposalId) {
    return refuse("PROPOSAL_CHANGED", "This proposal is no longer waiting for a decision");
  }
  const decided = (change: Partial<Run>): ToolResult<Run> => ({
    ok: true,
    data: {
      ...run,
      status: "running",
      proposal: null,
      stepsSinceDecision: 0,
      ...change,
      history: [...run.history, { at: answer.at.toISOString(), event: decision.action, result: `by ${answer.by}` }],
    },
  });

  switch (decision.action) {
    case "take_over":
      return decided({ status: "handed_over", outcome: { code: "TAKEN_OVER", message: "The coordinator took over" } });
    case "reject":
      if (!decision.reason.trim()) return refuse("REASON_MISSING", "A rejection needs a reason");
      return decided({ status: "rejected", outcome: { code: "REJECTED", message: decision.reason } });
    case "pick_patient": {
      if (proposal.kind !== "pick_patient") break;
      if (decision.fhirId === null) return decided({ patient: newPatient(run), step: "check_eligibility" });
      const picked = proposal.candidates.find((c) => c.fhirId === decision.fhirId);
      return picked ? decided({ patient: picked, step: "check_eligibility" }) : refuse("NOT_OFFERED", "Not a candidate");
    }
    case "change_slot": {
      if (proposal.kind !== "booking") break;
      const slot = proposal.otherSlots.find((s) => s.slotId === decision.slotId);
      if (!slot) return refuse("NOT_OFFERED", "This slot was not offered");
      // The drafted message names the old time, so it is written and approved again.
      return decided({ slots: [slot, ...run.slots.filter((s) => s !== slot)], step: "propose" });
    }
    case "approve": {
      if (decision.text !== undefined && !decision.text.trim()) return refuse("TEXT_MISSING", "The message is empty");
      if (proposal.kind === "request_info") {
        return decided({ approved: { ...proposal, text: decision.text ?? proposal.text }, step: "request_info" });
      }
      if (proposal.kind === "booking") {
        return decided({
          approved: { ...proposal, message: decision.text ?? proposal.message },
          step: proposal.patient.fhirId === null ? "create_patient" : "book",
        });
      }
    }
  }
  return refuse("NOT_ALLOWED", `"${decision.action}" does not answer this proposal`);
}

export function newPatient(run: Run): Run["patient"] {
  const { givenName, familyName, insuranceMemberId } = run.record!.patient;
  return { fhirId: null, name: `${givenName} ${familyName}`, insuranceMemberId };
}

/**
 * The same action in the same run always gets the same key, so doing it again after a crash changes nothing.
 * Keys are sorted first: a database can return the same data in another order, and that must not change the result.
 */
export function idempotencyKey(run: Run, step: Step, args: object): string {
  const sorted = JSON.stringify([run.id, step, args], (_, value) =>
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
      : value,
  );
  return createHash("sha256").update(sorted).digest("hex");
}

function refuse(code: string, message: string): ToolResult<never> {
  return { ok: false, error: { code, retryable: false, message } };
}
