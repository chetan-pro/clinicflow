// A whole small clinic in memory, shared by the tests of the agent.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after } from "node:test";
import type { Engine } from "@clinicflow/agent/engine";
import { memoryHolds } from "@clinicflow/agent/holds";
import type { Answer, Model } from "@clinicflow/agent/model";
import { decide, type Decision, type Run } from "@clinicflow/agent/run";
import type { FhirClient } from "@clinicflow/tools/fhir";
import type { IntakeRecord } from "@clinicflow/tools/intake";

export const NOW = new Date("2030-01-07T20:00:00Z"); // already 8 January at the clinic

export const person = (id: string, given: string, family: string, birthDate: string, memberId = "CF100001") => ({
  resourceType: "Patient", id, name: [{ given: [given], family }], birthDate,
  telecom: [{ system: "phone", value: "+91 00000 00001" }],
  identifier: [{ system: "urn:clinicflow:member-id", value: memberId }],
});
export const asha = person("asha", "Asha", "Bhosle", "1991-01-01");

// One small server plays the insurer and the messaging service. Like the real mock, it stores a message once per key.
export const inbox = new Map<string, { to: string; text: string }>();
/** What the server does next: statuses to fail with, and what the insurer says about prior approvals. */
export const service = { failures: [] as number[], priorAuth: "approved", priorAuthRequests: new Set<string>() };
const server = createServer(async (req, res) => {
  const body = JSON.parse((await req.toArray()).join("") || "{}");
  const failure = service.failures.shift();
  if (failure) return res.writeHead(failure).end("{}");
  if (req.url === "/eligibility") {
    return res.end(JSON.stringify(body.memberId.endsWith("0") ? { eligible: false, reason: "Plan ended" } : { eligible: true }));
  }
  if (req.url === "/prior-auth") {
    service.priorAuthRequests.add(body.idempotencyKey);
    return res.end(JSON.stringify({ required: true, status: service.priorAuth, authId: "PA-1" }));
  }
  if (req.url === "/prior-auth/PA-1") return res.end(JSON.stringify({ status: service.priorAuth }));
  if (!inbox.has(body.idempotencyKey)) inbox.set(body.idempotencyKey, { to: body.to, text: body.text });
  res.end(JSON.stringify({ messageId: [...inbox.keys()].indexOf(body.idempotencyKey) + "" }));
}).listen(0, "127.0.0.1");
await new Promise((resolve) => server.once("listening", resolve));
after(() => {
  server.closeAllConnections();
  server.close();
});

/** What a model gives back for a question that needs no tool. */
export const says = (answer: unknown): { ok: true; data: Answer } => ({
  ok: true,
  data: { text: JSON.stringify({ answer }), end: "complete", toolCalls: [], turn: [], inputTokens: 0, outputTokens: 0 },
});

/** People, three free slots, and a model that reads every note as `record`. */
export function clinic(record: IntakeRecord, patients: any[] = [asha]) {
  inbox.clear();
  Object.assign(service, { failures: [], priorAuth: "approved", priorAuthRequests: new Set() });
  const doctor = { resourceType: "Practitioner", id: "mehta", name: [{ given: ["Sameer"], family: "Mehta" }], address: [{ text: "City Clinic" }], telecom: [{ system: "email", value: "mehta@clinic.example" }] };
  const slots = ["s1", "s2", "s3"].map((id, i) => ({
    resourceType: "Slot", id, meta: { versionId: "1" }, status: "free", schedule: { reference: "Schedule/c1" },
    start: `2030-01-1${i}T09:00:00+05:30`, end: `2030-01-1${i}T09:30:00+05:30`,
  }));
  const around = [
    { resourceType: "Schedule", id: "c1", actor: [{ reference: "Practitioner/heart" }, { reference: "Location/baner" }] },
    { resourceType: "Practitioner", id: "heart", name: [{ given: ["Nisha"], family: "Rao" }] },
    { resourceType: "Location", id: "baner", name: "ClinicFlow Baner" },
  ];
  const appointments: any[] = [];
  const orders: any[] = [];
  const reports: any[] = [];
  const slotSearches: Record<string, string>[] = [];
  const byKey = (list: any[], value: string) =>
    list.filter((r) => r.identifier?.some((i: any) => `${i.system}|${i.value}` === value));

  const fhir: FhirClient = {
    async search(type, params) {
      const p = Object.fromEntries(params);
      if (type === "Practitioner") return { ok: true, data: [doctor] };
      if (type === "DiagnosticReport") {
        if (p["based-on"]) {
          const finished = p.status!.split(",");
          return { ok: true, data: reports.filter((r) => r.basedOn[0].reference === p["based-on"] && finished.includes(r.status)) };
        }
        return { ok: true, data: [...reports.filter((r) => r.id === p._id), ...orders, ...patients, doctor] };
      }
      if (type === "Patient" || type === "Appointment") {
        const list = type === "Patient" ? patients : appointments;
        if (p.identifier) return { ok: true, data: byKey(list, p.identifier) };
        if (p._id) return { ok: true, data: list.filter((r) => r.id === p._id) };
        return { ok: true, data: list.filter((r) => r.birthDate === p.birthdate || r.name[0].family === p.family) };
      }
      if (p._id) return { ok: true, data: [...slots.filter((s) => s.id === p._id), around[0]] };
      slotSearches.push(p);
      const place = p["schedule.actor:Location.name:contains"];
      const free = place && !"ClinicFlow Baner".includes(place) ? [] : slots.filter((s) => s.status === "free");
      return { ok: true, data: [...free, ...around] };
    },
    async transaction(writes) {
      const ids = writes.map(({ resource }: any) => {
        if (resource.resourceType === "Slot") return slots.find((s) => s.id === resource.id)!.status = "busy";
        const list = { Patient: patients, Appointment: appointments, ServiceRequest: orders }[resource.resourceType as string]!;
        const id = `${resource.resourceType}-${list.length + 1}`;
        list.push({ ...resource, id });
        return id;
      });
      // Records point to each other by temporary names until they are saved.
      writes.forEach((write, i) => {
        for (const a of appointments) for (const ref of a.basedOn ?? []) if (ref.reference === write.fullUrl) ref.reference = `ServiceRequest/${ids[i]}`;
      });
      return { ok: true, data: ids };
    },
  };

  const model: Model = {
    async answer({ input }) {
      let answer: unknown = record;
      if (input.startsWith("{")) answer = `Booked: ${Object.values(JSON.parse(input)).join(", ")}.`; // a draft
      return says(answer);
    },
  };
  const saved: string[] = [];
  const waits: number[] = [];
  const errors: unknown[] = [];
  const engine: Engine = {
    fhir, now: () => NOW,
    payer: { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` },
    messaging: { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` },
    connectModel: () => model,
    slotHolds: memoryHolds(),
    save: async (run) => void saved.push(JSON.stringify(run)),
    logError: (_id, error) => errors.push(error),
    wait: async (ms) => waits.push(ms),
  };
  return { engine, orders, reports, patients, slots, appointments, slotSearches, saved, waits, errors };
}

export const answer = (run: Run, decision: Decision, proposalId = run.proposal!.id) =>
  decide(run, { proposalId, by: "coordinator", at: NOW, decision });
export function decided(run: Run, decision: Decision): Run {
  const result = answer(run, decision);
  assert.ok(result.ok, JSON.stringify(result));
  return result.data;
}
export const steps = (run: Run) => run.history.map((h) => `${h.event}:${h.result}`);
export function booking(run: Run) {
  assert.equal(run.proposal?.kind, "booking", JSON.stringify(run.outcome));
  return run.proposal as Extract<Run["proposal"], { kind: "booking" }>;
}

