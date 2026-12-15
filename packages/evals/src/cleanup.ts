import type { CaseResult } from "./run-case.ts";

/**
 * Takes back what one case wrote to the FHIR server: its appointment, its test order, the patient it created, and it
 * frees the slot again. Without this, every eval would use up slots and leave new patients behind, so the next eval
 * would start from other data and its numbers could not be compared. It all happens in one transaction.
 * Messages stay in the mock outbox: their keys are new on every eval, so they change nothing.
 */
export async function undoCase(fhirUrl: string, { run, calls }: Pick<CaseResult, "run" | "calls">): Promise<string[]> {
  const entry: object[] = [];
  const undone: string[] = [];
  const remove = (url: string) => {
    entry.push({ request: { method: "DELETE", url } });
    undone.push(url);
  };

  if (run.booking) {
    remove(`Appointment/${run.booking.appointmentId}`);
    if (run.booking.serviceRequestId) remove(`ServiceRequest/${run.booking.serviceRequestId}`);
    const booked = calls.findLast((c) => c.name === "book_appointment" && c.result === "ok");
    const slotId = (booked?.details as { args?: { slotId?: string } } | undefined)?.args?.slotId;
    if (!slotId) throw new Error(`Run ${run.id} has a booking but no booked slot in its audit log`);
    const slot = await fhir(fhirUrl, "GET", `Slot/${slotId}`);
    entry.push({
      resource: { ...slot, status: "free" },
      request: { method: "PUT", url: `Slot/${slotId}`, ifMatch: `W/"${slot.meta.versionId}"` },
    });
    undone.push(`Slot/${slotId} freed`);
  }
  if (calls.some((c) => c.name === "create_patient" && c.result === "ok") && run.patient?.fhirId) {
    remove(`Patient/${run.patient.fhirId}`);
  }

  if (entry.length) await fhir(fhirUrl, "POST", "", { resourceType: "Bundle", type: "transaction", entry });
  return undone;
}

async function fhir(baseUrl: string, method: string, path: string, body?: object) {
  const res = await fetch(`${baseUrl}/${path}`, {
    method,
    headers: { "Content-Type": "application/fhir+json", Accept: "application/fhir+json" },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`Undoing an eval case: the FHIR server answered ${res.status} to ${method} /${path}: ${await res.text()}`);
  return res.json();
}
