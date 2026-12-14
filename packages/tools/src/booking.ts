import { randomUUID } from "node:crypto";
import { z } from "zod";
import { escapeSearchValue, type FhirClient, type FhirWrite, findByKey, keyIdentifier } from "./fhir.ts";
import type { ToolResult } from "./result.ts";

const Reference = z.object({ reference: z.string() });
// "Loose" keeps the fields we don't list, because saving a slot writes the whole record back.
const Slot = z.looseObject({
  resourceType: z.literal("Slot"),
  id: z.string(),
  meta: z.looseObject({ versionId: z.string() }),
  status: z.string(),
  start: z.string(),
  end: z.string(),
});
const Schedule = z.object({ resourceType: z.literal("Schedule"), actor: z.array(Reference) });
const SlotWithSchedule = z.array(z.discriminatedUnion("resourceType", [Slot, Schedule]));
const Appointment = z.object({ id: z.string(), basedOn: z.array(Reference).default([]) });

export type BookingRequest = {
  slotId: string;
  patientFhirId: string;
  reason: string;
  /** Set for a lab or imaging test. The order is then saved together with the appointment. */
  testOrder?: { testCode: string; testNameAsWritten: string; orderingDoctorFhirId: string };
  idempotencyKey: string;
};
export type Booking = { appointmentId: string; serviceRequestId: string | null };

/**
 * Books a slot. In one transaction it marks the slot busy and creates the appointment (and the test order).
 * The slot is only changed if nobody touched it since we read it, so two people can never get the same one.
 */
export async function bookAppointment(fhir: FhirClient, booking: BookingRequest): Promise<ToolResult<Booking>> {
  const search = await fhir.search("Slot", [
    ["_id", escapeSearchValue(booking.slotId)],
    ["_include", "Slot:schedule"],
  ]);
  if (!search.ok) return search;
  const records = SlotWithSchedule.parse(search.data);
  const slot = records.find((r) => r.resourceType === "Slot");
  const schedule = records.find((r) => r.resourceType === "Schedule");
  // Approval can take days, so the slot may be booked by now, or its time may have passed.
  if (!slot || !schedule || slot.status !== "free" || Date.parse(slot.start) <= Date.now()) {
    return ownBookingOrTaken(fhir, booking.idempotencyKey);
  }

  const patient = { reference: `Patient/${booking.patientFhirId}` };
  const identifier = [keyIdentifier(booking.idempotencyKey)];
  const order = booking.testOrder && testOrderWrite(booking.testOrder, patient, identifier);
  const saved = await fhir.transaction([
    {
      resource: { ...slot, status: "busy" },
      request: { method: "PUT", url: `Slot/${slot.id}`, ifMatch: `W/"${slot.meta.versionId}"` },
    },
    {
      resource: {
        resourceType: "Appointment",
        identifier,
        status: "booked",
        reasonCode: [{ text: booking.reason }],
        slot: [{ reference: `Slot/${slot.id}` }],
        start: slot.start,
        end: slot.end,
        ...(order && { basedOn: [{ reference: order.fullUrl }] }),
        participant: [patient, ...schedule.actor].map((actor) => ({ actor, status: "accepted" })),
      },
      request: { method: "POST", url: "Appointment" },
    },
    ...(order ? [order] : []),
  ]);
  if (saved.ok) return { ok: true, data: { appointmentId: saved.data[1]!, serviceRequestId: saved.data[2] ?? null } };
  return saved.error.code === "FHIR_CONFLICT" ? ownBookingOrTaken(fhir, booking.idempotencyKey) : saved;
}

function testOrderWrite(
  order: NonNullable<BookingRequest["testOrder"]>,
  subject: { reference: string },
  identifier: object[],
): FhirWrite {
  return {
    fullUrl: `urn:uuid:${randomUUID()}`,
    resource: {
      resourceType: "ServiceRequest",
      identifier,
      status: "active",
      intent: "order",
      // The doctor's own words stay on the order, so "left knee" is not lost.
      code: { coding: [{ system: "urn:clinicflow:test", code: order.testCode }], text: order.testNameAsWritten },
      subject,
      requester: { reference: `Practitioner/${order.orderingDoctorFhirId}` },
    },
    request: { method: "POST", url: "ServiceRequest" },
  };
}

/** The slot is gone. If an earlier try of this same request took it, that is success. Otherwise somebody else did. */
async function ownBookingOrTaken(fhir: FhirClient, idempotencyKey: string): Promise<ToolResult<Booking>> {
  const own = await findByKey(fhir, "Appointment", idempotencyKey);
  if (!own.ok) return own;
  if (own.data) {
    const { id, basedOn } = Appointment.parse(own.data);
    return { ok: true, data: { appointmentId: id, serviceRequestId: basedOn[0]?.reference.split("/")[1] ?? null } };
  }
  return {
    ok: false,
    error: { code: "SLOT_TAKEN", retryable: false, message: "This slot is no longer free. Look for slots again" },
  };
}
