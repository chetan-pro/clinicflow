import { bookAppointment } from "@clinicflow/tools/booking";
import { findSendingDoctor } from "@clinicflow/tools/doctors";
import type { FhirClient } from "@clinicflow/tools/fhir";
import type { Service } from "@clinicflow/tools/http";
import { checkComplete, type CompleteIntakeRecord, type IntakeRecord } from "@clinicflow/tools/intake";
import { draftMissingInfoRequest, requestMissingInfo, sendMessage } from "@clinicflow/tools/messages";
import { createPatient, searchPatient } from "@clinicflow/tools/patients";
import { checkEligibility } from "@clinicflow/tools/payer";
import type { ToolResult } from "@clinicflow/tools/result";
import { findSlots } from "@clinicflow/tools/slots";
import { draftMessage } from "./draft.ts";
import { extractReferral } from "./extract.ts";
import type { Model } from "./model.ts";
import { idempotencyKey, newPatient, type Proposal, type Run, type Step } from "./run.ts";

export type Services = { fhir: FhirClient; payer: Service; messaging: Service; model: Model; now: () => Date };

/**
 * What a step changes in the run. `event` is written to the history instead of "ok".
 * An error is retried if it is retryable, and otherwise goes to a person.
 */
type StepResult = ToolResult<Partial<Run> & { event?: string }>;

// A clear match is nearly certain (0.9) and has no rival that could be the same person (0.75).
const CLEAR_MATCH = 0.9;
const POSSIBLE_MATCH = 0.75;

const DAYS_AHEAD = { soon: 7, routine: 14 };

export const referralSteps: Record<Step, (run: Run, services: Services) => Promise<StepResult>> = {
  async extract(run, services) {
    const extracted = await extractReferral(services.model, run.text);
    if (!extracted.ok) return extracted;
    const record = extracted.data;
    // Urgent comes first: even a note with details missing must reach a person at once.
    if (record.urgency === "urgent") return handOver("URGENT", "The note says this is urgent", { record });
    if (record.kind === "test_order") return handOver("NOT_BUILT", "Test orders are not built yet", { record });

    const check = checkComplete(record);
    if (!check.complete) return askDoctor(run, services, record, check.missingFields);
    return next("match_patient", { record });
  },

  async match_patient(run, { fhir }) {
    const wanted = referral(run).patient;
    const search = await searchPatient(fhir, wanted);
    if (!search.ok) return search;
    const candidates = search.data;
    if (candidates.length === 0) return next("check_eligibility", { patient: newPatient(run) });

    const possible = candidates.filter((c) => c.matchScore >= POSSIBLE_MATCH);
    const best = candidates[0]!;
    // Two different member IDs can mean two different people, however well the name fits.
    const sameMember =
      !wanted.insuranceMemberId || !best.insuranceMemberId || wanted.insuranceMemberId === best.insuranceMemberId;
    if (possible.length === 1 && best.matchScore >= CLEAR_MATCH && sameMember) {
      return next("check_eligibility", { patient: best });
    }
    return propose(run, { kind: "pick_patient", candidates });
  },

  async check_eligibility(run, services) {
    const record = referral(run);
    const memberId = record.patient.insuranceMemberId ?? run.patient!.insuranceMemberId;
    if (!memberId) return askDoctor(run, services, record, ["patient.insuranceMemberId"]);
    const check = await checkEligibility(services.payer, { memberId, serviceType: record.specialty });
    if (!check.ok) return check;
    return check.data.eligible ? next("find_slots") : handOver("NOT_ELIGIBLE", check.data.reason);
  },

  async find_slots(run, { fhir, now }) {
    const { specialty, urgency, preferredLocation } = referral(run);
    if (urgency === "urgent") throw new Error("An urgent referral must never reach this step");
    const days = { from: clinicDate(now()), to: clinicDate(now(), DAYS_AHEAD[urgency]) };
    const remarks = [...run.remarks];
    let found = await findSlots(fhir, { specialty, ...days, ...(preferredLocation && { location: preferredLocation }) });
    if (!found.ok && found.error.code === "NO_SLOTS" && preferredLocation) {
      remarks.push(`The note asks for ${preferredLocation}, which has no free slot in this time`);
      found = await findSlots(fhir, { specialty, ...days });
    }
    return found.ok ? next("propose", { slots: found.data, remarks }) : found;
  },

  async propose(run, { model }) {
    const { patient } = run;
    const [slot, ...otherSlots] = run.slots;
    const record = referral(run);
    const draft = await draftMessage(
      model,
      {
        patientGivenName: record.patient.givenName,
        what: `${record.specialty} appointment`,
        start: slot!.start,
        place: slot!.location,
        practitioner: `Dr. ${slot!.practitioner}`,
      },
      null,
    );
    if (!draft.ok) return draft;
    return propose(run, {
      kind: "booking",
      patient: { fhirId: patient!.fhirId, name: patient!.name },
      slot: slot!,
      otherSlots,
      message: draft.data.text,
      remarks: run.remarks,
    });
  },

  async request_info(run, { fhir, messaging }) {
    const { doctorFhirId, text } = approved(run, "request_info");
    const message = { recipientFhirId: doctorFhirId, text };
    const sent = await requestMissingInfo(fhir, messaging, {
      ...message,
      idempotencyKey: idempotencyKey(run, "request_info", message),
    });
    return sent.ok ? { ok: true, data: { status: "awaiting_info" } } : sent;
  },

  async create_patient(run, { fhir }) {
    approved(run, "booking");
    const { patient } = referral(run);
    const created = await createPatient(fhir, patient, idempotencyKey(run, "create_patient", patient));
    return created.ok ? next("book", { patient: { ...run.patient!, fhirId: created.data.fhirId } }) : created;
  },

  async book(run, { fhir }) {
    const { slot } = approved(run, "booking");
    const visit = { slotId: slot.slotId, patientFhirId: run.patient!.fhirId!, reason: referral(run).reason };
    const booked = await bookAppointment(fhir, { ...visit, idempotencyKey: idempotencyKey(run, "book", visit) });
    if (booked.ok) return next("send_message", { appointmentId: booked.data.appointmentId });
    // Somebody else got the slot while this run waited. Find another one and ask again.
    if (booked.error.code !== "SLOT_TAKEN") return booked;
    const remarks = ["The slot approved before is no longer free, so this is another one"];
    return next("find_slots", { approved: null, slots: [], remarks, event: "SLOT_TAKEN" });
  },

  async send_message(run, { fhir, messaging }) {
    const message = { recipientFhirId: run.patient!.fhirId!, text: approved(run, "booking").message };
    const sent = await sendMessage(fhir, messaging, {
      ...message,
      idempotencyKey: idempotencyKey(run, "send_message", message),
    });
    if (!sent.ok) return sent;
    return { ok: true, data: { status: "done", outcome: { code: "BOOKED", message: "Booked and confirmed" } } };
  },
};

const next = (step: Step, change: Partial<Run> & { event?: string } = {}): StepResult => ({ ok: true, data: { ...change, step } });

const handOver = (code: string, message: string, change: Partial<Run> = {}): StepResult => ({
  ok: true,
  data: { ...change, status: "handed_over", outcome: { code, message } },
});

type WithoutId<T> = T extends unknown ? Omit<T, "id"> : never;

function propose(run: Run, proposal: WithoutId<Proposal>, change: Partial<Run> = {}): StepResult {
  const id = run.proposals + 1;
  return { ok: true, data: { ...change, status: "awaiting_approval", proposals: id, proposal: { id, ...proposal } } };
}

/** Prepares a request for missing details. If the sender can not be found on record, a person has to ask. */
async function askDoctor(run: Run, { fhir }: Services, record: IntakeRecord, missing: string[]): Promise<StepResult> {
  const { name, clinic } = record.kind === "specialist_referral" ? record.referringDoctor : record.orderingDoctor;
  const details = `Missing: ${missing.join(", ")}`;
  if (!name || !clinic) return handOver("SENDER_UNKNOWN", `The note does not say who sent it. ${details}`, { record });
  const doctor = await findSendingDoctor(fhir, { name, clinic });
  if (!doctor.ok && doctor.error.retryable) return doctor;
  if (!doctor.ok) return handOver("SENDER_UNKNOWN", `The sender is not on record. ${details}`, { record });
  const text = draftMissingInfoRequest(record, missing);
  return propose(run, { kind: "request_info", doctorFhirId: doctor.data.fhirId, text }, { record });
}

/** Every step that changes something goes through here, so none can run without an approval. */
function approved<K extends Proposal["kind"]>(run: Run, kind: K): Extract<Proposal, { kind: K }> {
  if (run.approved?.kind !== kind) throw new Error(`The step "${run.step}" needs an approved ${kind}`);
  return run.approved as Extract<Proposal, { kind: K }>;
}

function referral(run: Run): Extract<CompleteIntakeRecord, { kind: "specialist_referral" }> {
  const check = run.record && checkComplete(run.record);
  if (!check?.complete || check.record.kind !== "specialist_referral") throw new Error("This needs a complete referral");
  return check.record;
}

/** The date at the clinic, which can be a day ahead of the server's. */
function clinicDate(now: Date, daysLater = 0): string {
  const CLINIC_OFFSET_MINUTES = 330; // +05:30, with no summer time
  return new Date(now.getTime() + CLINIC_OFFSET_MINUTES * 60_000 + daysLater * 86_400_000).toISOString().slice(0, 10);
}
