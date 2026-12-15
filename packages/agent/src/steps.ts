import { bookAppointment } from "@clinicflow/tools/booking";
import { getPrepInstructions } from "@clinicflow/tools/catalog";
import { checkComplete, type CompleteIntakeRecord } from "@clinicflow/tools/intake";
import { draftMissingInfoRequest, requestMissingInfo, sendMessage } from "@clinicflow/tools/messages";
import { createPatient, searchPatient } from "@clinicflow/tools/patients";
import { checkEligibility } from "@clinicflow/tools/payer";
import type { ToolResult } from "@clinicflow/tools/result";
import { findSlots, findTestSlots } from "@clinicflow/tools/slots";
import { chooseSlots, type SlotSearch } from "./choose-slots.ts";
import { clinicDate } from "./clinic-time.ts";
import { draftMessage } from "./draft.ts";
import { extractReferral } from "./extract.ts";
import { afterMatch, newPatient, type Offer, type Run, type Step } from "./run.ts";
import { approved, askDoctor, complete, end, handOver, next, propose, type Services, type StepFunction, wait, withKey } from "./step.ts";
import { look_up_test, propose_report, request_prior_auth, send_report } from "./test-order.ts";

// A clear match is nearly certain (0.9) and has no rival that could be the same person (0.75).
const CLEAR_MATCH = 0.9;
const POSSIBLE_MATCH = 0.75;

const DAYS_AHEAD = { soon: 7, routine: 14 };

/** Every step of both workflows. A referral and a test order share most of them. */
export const steps: Record<Step, StepFunction> = {
  look_up_test,
  request_prior_auth,
  propose_report,
  send_report,

  async extract(run, services) {
    const extracted = await services.tool("extract_referral", {}, () => extractReferral(services.models.small, run.text, run.replies));
    if (!extracted.ok) return extracted;
    const record = extracted.data;
    // Urgent comes first: even a note with details missing must reach a person at once.
    if (record.urgency === "urgent") return handOver("URGENT", "The note says this is urgent", { record });

    const check = checkComplete(record);
    if (check.complete) return next("match_patient", { record });
    const missing = check.missingFields;
    return askDoctor(run, services, record, missingText(missing), draftMissingInfoRequest(record, missing));
  },

  async match_patient(run, { fhir, tool }) {
    const wanted = complete(run).patient;
    const search = await tool("search_patient", wanted, () => searchPatient(fhir, wanted));
    if (!search.ok) return search;
    const candidates = search.data;
    if (candidates.length === 0) return next(afterMatch(run), { patient: newPatient(run) });

    const possible = candidates.filter((c) => c.matchScore >= POSSIBLE_MATCH);
    const best = candidates[0]!;
    // Two different member IDs can mean two different people, however well the name fits.
    const sameMember =
      !wanted.insuranceMemberId || !best.insuranceMemberId || wanted.insuranceMemberId === best.insuranceMemberId;
    if (possible.length === 1 && best.matchScore >= CLEAR_MATCH && sameMember) {
      return next(afterMatch(run), { patient: best });
    }
    return propose(run, { kind: "pick_patient", candidates });
  },

  async check_eligibility(run, services) {
    const record = complete(run);
    const patient = run.patient!;
    const memberId = record.patient.insuranceMemberId ?? patient.insuranceMemberId;
    if (!memberId) {
      const missing = ["patient.insuranceMemberId"];
      return askDoctor(run, services, record, missingText(missing), draftMissingInfoRequest(record, missing));
    }
    const serviceType = record.kind === "test_order" ? run.test!.testCode : record.specialty;
    const question = { memberId, serviceType };
    const check = await services.tool("check_eligibility", question, () => checkEligibility(services.payer, question));
    if (!check.ok) return check;
    if (!check.data.eligible) return handOver("NOT_ELIGIBLE", check.data.reason);
    if (!run.test?.needsPriorAuth) return next("find_slots");
    // Asking the insurer opens a request there, so the coordinator approves it first.
    const { testCode, name: testName } = run.test;
    return propose(run, { kind: "prior_auth", patientName: patient.name, memberId, testCode, testName });
  },

  async find_slots(run, services) {
    const record = complete(run);
    const skip = await services.slotHolds.heldByOthers(run.id);
    const remarks = [...run.remarks];
    const { timeWish } = record;
    const place = placeWishIn(record);
    const usual = { from: clinicDate(services.now()), to: clinicDate(services.now(), daysAhead(record)) };

    // Only a wish in the doctor's own words needs a model. Without one, the earliest slot is the right one.
    if (timeWish) {
      const search: SlotSearch = ({ atPlaceAskedFor, ...window }) =>
        findOffers(run, record, services, { ...window, asWished: atPlaceAskedFor }, skip);
      const chosen = await chooseSlots(services.models.large, { timeWish, place, today: services.now() }, search);
      if (!chosen.ok) return chosen;
      const [first] = chosen.data;
      if (first) {
        remarks.push(`Chosen for what the note says: "${timeWish}"`);
        if (clinicDate(new Date(first.start)) > usual.to) {
          remarks.push(`This is later than the ${daysAhead(record)} days we search for a visit marked "${record.urgency}"`);
        }
        if (!isAtPlaceAskedFor(record, first)) remarks.push(`The note asks for ${place}, but this one is elsewhere`);
        return next("propose", { slots: await holdFirst(run, chosen.data, services), remarks });
      }
      remarks.push(`No free time was found that fits what the note says: "${timeWish}"`);
    }

    let found = await findOffers(run, record, services, { ...usual, asWished: true }, skip);
    if (!found.ok && !found.error.retryable && place) {
      remarks.push(`The note asks for ${place}, but: ${found.error.message}`);
      found = await findOffers(run, record, services, { ...usual, asWished: false }, skip);
    }
    return found.ok ? next("propose", { slots: await holdFirst(run, found.data, services), remarks }) : found;
  },

  async propose(run, { models, tool }) {
    const [slot, ...otherSlots] = run.slots as [Offer, ...Offer[]];
    const { fhirId, name } = run.patient!;
    const record = complete(run);
    const testCode = run.test?.testCode;
    const prep = testCode ? await tool("get_prep_instructions", { testCode }, () => getPrepInstructions(testCode)) : null;
    if (prep && !prep.ok) return prep;
    const visit = {
      patientGivenName: record.patient.givenName,
      what: record.kind === "test_order" ? run.test!.name : `${record.specialty} appointment`,
      start: slot.start,
      place: slot.atHome ? "your home" : slot.place,
      practitioner: slot.practitioner && `Dr. ${slot.practitioner}`,
    };
    const prepText = prep?.data.text ?? null;
    const draft = await tool("draft_message", { ...visit, prepText }, () => draftMessage(models.small, visit, prepText));
    if (!draft.ok) return draft;
    const { remarks } = run;
    const message = draft.data.text;
    return propose(run, { kind: "booking", patient: { fhirId, name }, slot, otherSlots, message, remarks });
  },

  async request_info(run, { fhir, messaging, tool }) {
    const { id: proposalId, doctorFhirId, text } = approved(run, "request_info");
    const message = { recipientFhirId: doctorFhirId, text };
    // The proposal is part of the key: after an unclear reply, the same question must really be sent again.
    const { idempotencyKey } = withKey(run, { ...message, proposalId });
    const sent = await tool("request_missing_info", { ...message, idempotencyKey }, () =>
      requestMissingInfo(fhir, messaging, { ...message, idempotencyKey }),
    );
    return sent.ok ? wait("awaiting_info") : sent;
  },

  async create_patient(run, { fhir, tool }) {
    approved(run, "booking");
    const { patient } = complete(run);
    const args = withKey(run, patient);
    const created = await tool("create_patient", args, () => createPatient(fhir, patient, args.idempotencyKey));
    return created.ok ? next("book", { patient: { ...run.patient!, fhirId: created.data.fhirId } }) : created;
  },

  async book(run, { fhir, tool }) {
    const { slot } = approved(run, "booking");
    const record = complete(run);
    const { slotId, start: visitStart } = slot;
    const visit = withKey(run, {
      slotId,
      patientFhirId: run.patient!.fhirId!,
      ...(record.kind === "test_order"
        ? {
            reason: run.test!.name,
            testOrder: {
              testCode: run.test!.testCode,
              testNameAsWritten: record.testNameAsWritten,
              orderingDoctorFhirId: run.test!.doctorFhirId,
            },
          }
        : { reason: record.reason }),
    });
    const booked = await tool("book_appointment", visit, () => bookAppointment(fhir, visit));
    if (booked.ok) return next("send_message", { booking: { ...booked.data, visitStart } });
    // Somebody else got the slot while this run waited. Find another one and ask again.
    if (booked.error.code !== "SLOT_TAKEN") return booked;
    const remarks = ["The slot approved before is no longer free, so this is another one"];
    return next("find_slots", { approved: null, slots: [], remarks, event: "SLOT_TAKEN" });
  },

  async send_message(run, { fhir, messaging, tool }) {
    const message = withKey(run, { recipientFhirId: run.patient!.fhirId!, text: approved(run, "booking").message });
    const sent = await tool("send_message", message, () => sendMessage(fhir, messaging, message));
    if (!sent.ok) return sent;
    return run.test ? wait("awaiting_report") : end("done", "BOOKED", "Booked and confirmed");
  },
};

const missingText = (fields: string[]) => `Missing: ${fields.join(", ")}`;

/** The place the note asks for, if it asks for one. */
function placeWishIn(record: CompleteIntakeRecord): string | null {
  if (record.kind === "test_order") return record.homeCollectionRequested ? "a sample taken at home" : null;
  return record.preferredLocation;
}

function isAtPlaceAskedFor(record: CompleteIntakeRecord, offer: Offer): boolean {
  if (record.kind === "test_order") return offer.atHome === record.homeCollectionRequested;
  return offer.place.toLowerCase().includes(record.preferredLocation?.toLowerCase() ?? "");
}

function daysAhead({ urgency }: CompleteIntakeRecord): number {
  if (urgency === "urgent") throw new Error("An urgent note must never reach this step");
  return DAYS_AHEAD[urgency];
}

async function findOffers(
  run: Run,
  record: CompleteIntakeRecord,
  { fhir, tool }: Services,
  { asWished, ...window }: { asWished: boolean; from: string; to: string; hours?: { from: string; to: string } },
  skip: ReadonlySet<string>,
): Promise<ToolResult<Offer[]>> {
  if (record.kind === "test_order") {
    const atHome = asWished && record.homeCollectionRequested;
    const wanted = { testCode: run.test!.testCode, homeCollection: atHome, ...window };
    const found = await tool("find_test_slots", wanted, () => findTestSlots(fhir, wanted, skip));
    return found.ok ? { ok: true, data: found.data.map((slot) => ({ ...slot, practitioner: null, atHome })) } : found;
  }
  const location = asWished ? record.preferredLocation : null;
  const wanted = { specialty: record.specialty, ...window, ...(location && { location }) };
  const found = await tool("find_slots", wanted, () => findSlots(fhir, wanted, skip));
  if (!found.ok) return found;
  const offers = found.data.map(({ location: place, ...slot }) => ({ ...slot, place, atHome: false }));
  return { ok: true, data: offers };
}

/**
 * Holds the first slot that no other run holds and puts it first, so this run proposes it. Another run may have
 * taken a slot since the search; then the next one is tried. If every slot is held, they are proposed as they are,
 * and booking still checks that the slot is free.
 */
async function holdFirst(run: Run, offers: Offer[], { slotHolds }: Services): Promise<Offer[]> {
  for (const offer of offers) {
    if (await slotHolds.claim(run.id, offer.slotId)) return [offer, ...offers.filter((o) => o !== offer)];
  }
  return offers;
}
