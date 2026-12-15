import { findSendingDoctor } from "@clinicflow/tools/doctors";
import type { FhirClient } from "@clinicflow/tools/fhir";
import type { Service } from "@clinicflow/tools/http";
import { checkComplete, type CompleteIntakeRecord, type IntakeRecord } from "@clinicflow/tools/intake";
import type { ToolResult } from "@clinicflow/tools/result";
import type { ModelSize } from "./config.ts";
import type { SlotHolds } from "./holds.ts";
import type { Model } from "./model.ts";
import { idempotencyKey, type Proposal, type Run, type Step } from "./run.ts";

export type Services = {
  fhir: FhirClient;
  payer: Service;
  messaging: Service;
  models: Record<ModelSize, Model>;
  now: () => Date;
  /** Which slots other runs are proposing, so this run proposes another one. */
  slotHolds: SlotHolds;
  /** Every tool is called through here, so that no call is missing from the audit log. */
  tool: <T>(name: ToolName, args: object, call: () => ToolResult<T> | Promise<ToolResult<T>>) => Promise<ToolResult<T>>;
};

export type ToolName =
  | "extract_referral" | "search_patient" | "create_patient" | "check_eligibility" | "find_slots"
  | "book_appointment" | "draft_message" | "send_message" | "request_missing_info"
  | "lookup_test" | "get_prep_instructions" | "check_prior_auth" | "find_test_slots" | "send_result_to_orderer";

/** One call for the audit log: a tool by its name, or a model by its exact name. The result is "ok" or the error's code. */
export type Call = { at: string; kind: "tool_call" | "model_call"; name: string; result: string; details: object };

/**
 * What a step changes in the run. `event` is written to the history instead of "ok".
 * An error is retried if it is retryable, and otherwise goes to a person.
 */
export type StepResult = ToolResult<Partial<Run> & { event?: string }>;
export type StepFunction = (run: Run, services: Services) => Promise<StepResult>;

export const next = (step: Step, change: Partial<Run> & { event?: string } = {}): StepResult => ({
  ok: true,
  data: { ...change, step },
});

export const wait = (status: Run["status"], change: Partial<Run> = {}): StepResult => ({
  ok: true,
  data: { ...change, status },
});

export const end = (status: Run["status"], code: string, message: string, change: Partial<Run> = {}): StepResult => ({
  ok: true,
  data: { ...change, status, outcome: { code, message } },
});

export const handOver = (code: string, message: string, change: Partial<Run> = {}): StepResult =>
  end("handed_over", code, message, change);

type WithoutId<T> = T extends unknown ? Omit<T, "id"> : never;

export function propose(run: Run, proposal: WithoutId<Proposal>, change: Partial<Run> = {}): StepResult {
  const id = run.proposals + 1;
  return wait("awaiting_approval", { ...change, proposals: id, proposal: { id, ...proposal } });
}

/** Prepares a question to the doctor. If the sender can not be found on record, a person has to ask. */
export async function askDoctor(
  run: Run,
  { fhir }: Services,
  record: IntakeRecord,
  problem: string,
  text: string,
): Promise<StepResult> {
  const doctor = await findSender(fhir, record);
  if (doctor.ok) return propose(run, { kind: "request_info", doctorFhirId: doctor.data.fhirId, text }, { record });
  return doctor.error.retryable ? doctor : handOver("SENDER_UNKNOWN", `${problem}. ${doctor.error.message}`, { record });
}

export async function findSender(fhir: FhirClient, record: IntakeRecord): Promise<ToolResult<{ fhirId: string }>> {
  const { name, clinic } = record.kind === "test_order" ? record.orderingDoctor : record.referringDoctor;
  if (name && clinic) return findSendingDoctor(fhir, { name, clinic });
  const message = "The note does not say who sent it, or from which clinic";
  return { ok: false, error: { code: "SENDER_UNKNOWN", retryable: false, message } };
}

/** Every step that changes something goes through here, so none can run without an approval. */
export function approved<K extends Proposal["kind"]>(run: Run, kind: K): Extract<Proposal, { kind: K }> {
  if (run.approved?.kind !== kind) throw new Error(`The step "${run.step}" needs an approved ${kind}`);
  return run.approved as Extract<Proposal, { kind: K }>;
}

export function complete(run: Run): CompleteIntakeRecord {
  const check = run.record && checkComplete(run.record);
  if (!check?.complete) throw new Error(`The step "${run.step}" needs a complete record`);
  return check.record;
}

/** Adds the key that makes this action safe to repeat. Every step that changes something sends its arguments this way. */
export const withKey = <T extends object>(run: Run, args: T): T & { idempotencyKey: string } => ({
  ...args,
  idempotencyKey: idempotencyKey(run, run.step, args),
});
