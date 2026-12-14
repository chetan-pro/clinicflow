import assert from "node:assert/strict";
import { test } from "node:test";
import { bookAppointment, type BookingRequest } from "@clinicflow/tools/booking";
import type { FhirClient, FhirWrite } from "@clinicflow/tools/fhir";

const conflict = { ok: false, error: { code: "FHIR_CONFLICT", retryable: false, message: "" } } as const;

/** A tiny FHIR server in memory with one slot. Like the real one, it refuses a change based on an old version. */
function fakeFhir(slot: { status?: string; start?: string } = {}) {
  let version = 7; // not 1, so a tool that ignores the real version fails
  let stored: any = {
    resourceType: "Slot", id: "s1", status: "free", start: "2030-01-07T09:00:00+05:30", end: "2030-01-07T09:30:00+05:30",
    comment: "kept as it is", ...slot,
  };
  const saved: Record<string, any[]> = { Appointment: [], ServiceRequest: [] };
  const fhir: FhirClient = {
    async search(type, params) {
      if (type === "Slot") {
        const schedule = { resourceType: "Schedule", actor: [{ reference: "Practitioner/d1" }, { reference: "Location/l1" }] };
        return { ok: true, data: [{ ...stored, meta: { versionId: String(version) } }, schedule] };
      }
      const key = params.find(([name]) => name === "identifier")![1].split("|")[1];
      return { ok: true, data: saved[type]!.filter((r) => r.identifier[0].value === key) };
    },
    async transaction(writes: FhirWrite[]) {
      const [slotWrite, ...others] = writes;
      if (slotWrite!.request.ifMatch !== `W/"${version}"`) return conflict;
      version++;
      stored = slotWrite!.resource;
      const ids = others.map(({ resource }: any) => {
        const list = saved[resource.resourceType]!;
        return list[list.push({ ...resource, id: `${resource.resourceType}-${list.length + 1}` }) - 1].id;
      });
      return { ok: true, data: ["s1", ...ids] };
    },
  };
  return { fhir, saved, slot: () => stored };
}

const request = (idempotencyKey: string, more: Partial<BookingRequest> = {}): BookingRequest => ({
  slotId: "s1", patientFhirId: "p1", reason: "Rash", idempotencyKey, ...more,
});
const outcome = (r: Awaited<ReturnType<typeof bookAppointment>>) => (r.ok ? r.data.appointmentId : r.error.code);

test("books the slot and leaves its other details alone", async () => {
  const { fhir, saved, slot } = fakeFhir();
  assert.deepEqual(await bookAppointment(fhir, request("a")), {
    ok: true,
    data: { appointmentId: "Appointment-1", serviceRequestId: null },
  });
  assert.equal(slot().status, "busy");
  assert.equal(slot().comment, "kept as it is");
  assert.deepEqual(
    saved.Appointment![0].participant.map((p: any) => p.actor.reference),
    ["Patient/p1", "Practitioner/d1", "Location/l1"],
  );
});

test("when many people want one slot at the same moment, one gets it", async () => {
  const { fhir, saved } = fakeFhir();
  const results = await Promise.all(Array.from({ length: 10 }, (_, i) => bookAppointment(fhir, request(`person-${i}`))));
  assert.equal(results.filter((r) => r.ok).length, 1);
  assert.equal(results.filter((r) => outcome(r) === "SLOT_TAKEN").length, 9);
  assert.equal(saved.Appointment!.length, 1);
});

test("repeating a request returns the same booking, at once or later", async () => {
  const { fhir, saved } = fakeFhir();
  const together = await Promise.all(Array.from({ length: 10 }, () => bookAppointment(fhir, request("a"))));
  const later = await bookAppointment(fhir, request("a"));
  assert.deepEqual(new Set([...together, later].map(outcome)), new Set(["Appointment-1"]));
  assert.equal(saved.Appointment!.length, 1);
});

test("a slot that is busy or in the past is not booked", async () => {
  for (const slot of [{ status: "busy" }, { start: "2020-01-07T09:00:00+05:30" }]) {
    const { fhir, saved } = fakeFhir(slot);
    const result = await bookAppointment(fhir, request("a"));
    assert.ok(!result.ok);
    assert.deepEqual([result.error.code, result.error.retryable], ["SLOT_TAKEN", false]);
    assert.equal(saved.Appointment!.length, 0);
  }
});

test("a test order is saved with the booking, in the doctor's own words", async () => {
  const { fhir, saved } = fakeFhir();
  const testOrder = { testCode: "MRI-KNEE", testNameAsWritten: "MRI of the left knee", orderingDoctorFhirId: "dr-mehta" };
  const expected = { ok: true, data: { appointmentId: "Appointment-1", serviceRequestId: "ServiceRequest-1" } };
  assert.deepEqual(await bookAppointment(fhir, request("a", { testOrder })), expected);
  const order = saved.ServiceRequest![0];
  assert.equal(order.code.text, "MRI of the left knee");
  assert.equal(order.requester.reference, "Practitioner/dr-mehta");
});
