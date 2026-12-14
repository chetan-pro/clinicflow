import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import { continueRun, type Engine } from "@clinicflow/agent/engine";
import type { Model } from "@clinicflow/agent/model";
import { decide, type Decision, idempotencyKey, type Run, startRun } from "@clinicflow/agent/run";
import type { FhirClient } from "@clinicflow/tools/fhir";
import type { IntakeRecord } from "@clinicflow/tools/intake";

type Referral = Extract<IntakeRecord, { kind: "specialist_referral" }>;
const NOW = new Date("2030-01-07T20:00:00Z"); // already 8 January at the clinic

const referral = (change: Partial<Omit<Referral, "patient">> & { patient?: Partial<Referral["patient"]> } = {}): Referral => ({
  kind: "specialist_referral",
  referringDoctor: { name: "Dr. Mehta", clinic: "City Clinic" },
  specialty: "cardiology", reason: "Palpitations", urgency: "routine", preferredLocation: null,
  ...change,
  patient: {
    givenName: "Asha", familyName: "Bhosle", birthDate: "1991-01-01", phone: null, insuranceMemberId: null,
    ...change.patient,
  },
});

const person = (id: string, given: string, family: string, birthDate: string, memberId = "CF100001") => ({
  resourceType: "Patient", id, name: [{ given: [given], family }], birthDate,
  telecom: [{ system: "phone", value: "+91 00000 00001" }],
  identifier: [{ system: "urn:clinicflow:member-id", value: memberId }],
});
const asha = person("asha", "Asha", "Bhosle", "1991-01-01");

// One small server plays the insurer and the messaging service. Like the real mock, it stores a message once per key.
const inbox = new Map<string, { to: string; text: string }>();
let failures: number[] = []; // statuses to answer before working again
const server = createServer(async (req, res) => {
  const body = JSON.parse((await req.toArray()).join(""));
  const failure = failures.shift();
  if (failure) return res.writeHead(failure).end("{}");
  if (req.url === "/eligibility") {
    return res.end(JSON.stringify(body.memberId.endsWith("0") ? { eligible: false, reason: "Plan ended" } : { eligible: true }));
  }
  if (!inbox.has(body.idempotencyKey)) inbox.set(body.idempotencyKey, { to: body.to, text: body.text });
  res.end(JSON.stringify({ messageId: [...inbox.keys()].indexOf(body.idempotencyKey) + "" }));
}).listen(0, "127.0.0.1");
await new Promise((resolve) => server.once("listening", resolve));
after(() => {
  server.closeAllConnections();
  server.close();
});

/** A whole small clinic in memory: people, two free slots, and a model that reads every note as `record`. */
function clinic(record: IntakeRecord, patients: any[] = [asha]) {
  inbox.clear();
  failures = [];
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
  const slotSearches: Record<string, string>[] = [];
  const byKey = (list: any[], value: string) =>
    list.filter((r) => r.identifier?.some((i: any) => `${i.system}|${i.value}` === value));

  const fhir: FhirClient = {
    async search(type, params) {
      const p = Object.fromEntries(params);
      if (type === "Practitioner") return { ok: true, data: [doctor] };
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
        const list = resource.resourceType === "Patient" ? patients : appointments;
        const id = `new-${list.length + 1}`;
        list.push({ ...resource, id });
        return id;
      });
      return { ok: true, data: ids };
    },
  };

  const model: Model = {
    async answer({ input }) {
      let answer: unknown = record;
      if (input.startsWith("{")) answer = `Booked: ${Object.values(JSON.parse(input)).join(", ")}.`; // a draft
      return { ok: true, data: { text: JSON.stringify({ answer }), end: "complete", inputTokens: 0, outputTokens: 0 } };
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
    save: async (run) => void saved.push(JSON.stringify(run)),
    logError: (_id, error) => errors.push(error),
    wait: async (ms) => waits.push(ms),
  };
  return { engine, patients, slots, appointments, slotSearches, saved, waits, errors };
}

const answer = (run: Run, decision: Decision, proposalId = run.proposal!.id) =>
  decide(run, { proposalId, by: "coordinator", at: NOW, decision });
function decided(run: Run, decision: Decision): Run {
  const result = answer(run, decision);
  assert.ok(result.ok, JSON.stringify(result));
  return result.data;
}
const steps = (run: Run) => run.history.map((h) => `${h.event}:${h.result}`);
function booking(run: Run) {
  assert.equal(run.proposal?.kind, "booking", JSON.stringify(run.outcome));
  return run.proposal as Extract<Run["proposal"], { kind: "booking" }>;
}

test("a referral waits for approval with nothing changed, then is booked and confirmed as approved", async () => {
  const { engine, appointments } = clinic(referral());
  const waiting = await continueRun(startRun("r1", "note"), engine);
  assert.equal(waiting.status, "awaiting_approval");
  assert.equal(booking(waiting).slot.slotId, "s1");
  assert.deepEqual([appointments.length, inbox.size], [0, 0]);

  const done = await continueRun(decided(waiting, { action: "approve", text: "My own words" }), engine);
  assert.deepEqual([done.status, done.outcome?.code, appointments.length], ["done", "BOOKED", 1]);
  assert.deepEqual([...inbox.values()], [{ to: "+91 00000 00001", text: "My own words" }]);
  assert.deepEqual(steps(done), [
    "extract:ok", "match_patient:ok", "check_eligibility:ok", "find_slots:ok", "propose:ok",
    "approve:by coordinator", "book:ok", "send_message:BOOKED",
  ]);
});

test("after a crash at any point, the run ends the same, with one booking and one message", async () => {
  const stranger = referral({ patient: { insuranceMemberId: "CF100055", phone: "+91 00000 00055" } });
  let crashes = 0;
  for (let crashAt = 1; ; crashAt++) {
    const { engine, patients, appointments, saved } = clinic(stranger, []);
    let saves = 0;
    const crashing: Engine = {
      ...engine,
      save: async (run) => {
        if (++saves === crashAt) throw new Error("the power went out before this was saved");
        await engine.save(run);
      },
    };
    let last = startRun("r1", "note");
    const keepGoing = async () => {
      while (last.status === "running") {
        await continueRun(last, crashing).catch(() => crashes++);
        if (saved.length) last = JSON.parse(saved.at(-1)!);
      }
    };
    await keepGoing();
    last = decided(last, { action: "approve" });
    saved.length = 0;
    await keepGoing();
    assert.deepEqual([last.status, patients.length, appointments.length, inbox.size], ["done", 1, 1, 1], `crash ${crashAt}`);
    if (saves < crashAt) break;
  }
  assert.equal(crashes, 8, "every one of the 8 steps must have crashed once");
});

test("if the slot goes to somebody else during the wait, the run finds another and asks again", async () => {
  const { engine, slots, appointments } = clinic(referral());
  const first = await continueRun(startRun("r1", "note"), engine);
  slots[0]!.status = "busy";
  const second = await continueRun(decided(first, { action: "approve" }), engine);
  assert.equal(second.status, "awaiting_approval");
  assert.equal(booking(second).slot.slotId, "s2");
  assert.match(booking(second).message, /11 January/);
  assert.match(booking(second).remarks[0]!, /no longer free/);
  assert.ok(steps(second).includes("book:SLOT_TAKEN"));
  assert.equal(appointments.length, 0);
  assert.equal((await continueRun(decided(second, { action: "approve" }), engine)).status, "done");
});

test("an old or repeated decision is refused, and so is one that does not fit", async () => {
  const { engine } = clinic(referral());
  const first = await continueRun(startRun("r1", "note"), engine);
  const second = await continueRun(decided(first, { action: "change_slot", slotId: "s3" }), engine);
  const code = (run: Run, decision: Decision, id?: number) => {
    const result = answer(run, decision, id);
    return result.ok || result.error.code;
  };
  assert.equal(code(second, { action: "approve" }, first.proposal!.id), "PROPOSAL_CHANGED");
  assert.equal(code(decided(second, { action: "approve" }), { action: "approve" }, 2), "PROPOSAL_CHANGED");
  assert.equal(code(second, { action: "change_slot", slotId: "made-up" }), "NOT_OFFERED");
  assert.equal(code(second, { action: "pick_patient", fhirId: "asha" }), "NOT_ALLOWED");
  assert.equal(code(second, { action: "approve", text: " " }), "TEXT_MISSING");
  assert.equal(code(second, { action: "reject", reason: "" }), "REASON_MISSING");
});

test("changing the slot writes a new message for the new time, which needs its own approval", async () => {
  const { engine } = clinic(referral());
  const first = await continueRun(startRun("r1", "note"), engine);
  const second = await continueRun(decided(first, { action: "change_slot", slotId: "s3" }), engine);
  assert.equal(second.status, "awaiting_approval");
  assert.deepEqual([booking(second).slot.slotId, booking(second).otherSlots.map((s) => s.slotId)], ["s3", ["s1", "s2"]]);
  assert.match(booking(second).message, /12 January/);
});

test("a rejected or taken-over run ends and changes nothing", async () => {
  for (const [decision, status] of [
    [{ action: "reject", reason: "Patient moved away" }, "rejected"],
    [{ action: "take_over" }, "handed_over"],
  ] as const) {
    const { engine, appointments } = clinic(referral());
    const run = await continueRun(decided(await continueRun(startRun("r1", "note"), engine), decision), engine);
    assert.deepEqual([run.status, appointments.length, inbox.size], [status, 0, 0]);
  }
});

test("urgent notes go to a person at once, even with details missing", async () => {
  const { engine } = clinic(referral({ urgency: "urgent", specialty: null }));
  const run = await continueRun(startRun("r1", "note"), engine);
  assert.deepEqual([run.status, run.outcome?.code, steps(run)], ["handed_over", "URGENT", ["extract:URGENT"]]);
});

test("missing details are asked for after approval; an unknown sender goes to a person", async () => {
  const { engine } = clinic(referral({ patient: { birthDate: null } }));
  const waiting = await continueRun(startRun("r1", "note"), engine);
  assert.deepEqual([waiting.proposal?.kind, inbox.size], ["request_info", 0]);
  const asked = await continueRun(decided(waiting, { action: "approve" }), engine);
  assert.equal(asked.status, "awaiting_info");
  const [message] = inbox.values();
  assert.equal(message!.to, "mehta@clinic.example");
  assert.match(message!.text, /date of birth/);

  for (const clinicName of [null, "Another Clinic"]) {
    const { engine } = clinic(referral({ reason: null, referringDoctor: { name: "Dr. Mehta", clinic: clinicName } }));
    assert.equal((await continueRun(startRun("r1", "note"), engine)).outcome?.code, "SENDER_UNKNOWN");
  }
});

test("only a clear patient match is used without asking", async () => {
  const twin = person("twin", "Asha", "Bhosle", "1991-01-01", "CF100002");
  const otherDate = person("other", "Asha", "Bhosle", "1960-05-05");
  const kind = async (patients: any[], memberId: string | null = null) => {
    const { engine } = clinic(referral({ patient: { insuranceMemberId: memberId } }), patients);
    return (await continueRun(startRun("r1", "note"), engine)).proposal?.kind;
  };
  assert.equal(await kind([asha]), "booking");
  assert.equal(await kind([asha, otherDate]), "booking");
  assert.equal(await kind([asha, twin]), "pick_patient");
  assert.equal(await kind([otherDate]), "pick_patient", "the birth date is wrong somewhere");
  assert.equal(await kind([asha], "CF100099"), "pick_patient", "the member ID belongs to somebody else");

  const { engine } = clinic(referral(), [asha, twin]);
  const asked = await continueRun(startRun("r1", "note"), engine);
  const picked = await continueRun(decided(asked, { action: "pick_patient", fhirId: "twin" }), engine);
  assert.equal(booking(picked).patient.fhirId, "twin");
});

test("an ineligible patient gets no proposal", async () => {
  const { engine } = clinic(referral({ patient: { insuranceMemberId: "CF100010" } }), []);
  const run = await continueRun(startRun("r1", "note"), engine);
  assert.deepEqual([run.status, run.outcome, run.proposal], ["handed_over", { code: "NOT_ELIGIBLE", message: "Plan ended" }, null]);
});

test("slots are searched from today at the clinic, and a full branch is replaced with a remark", async () => {
  const { engine, slotSearches } = clinic(referral({ urgency: "soon", preferredLocation: "Kothrud" }));
  const run = await continueRun(startRun("r1", "note"), engine);
  assert.equal(slotSearches.length, 2);
  assert.match(slotSearches[0]!.start!, /^le2030-01-15/); // 7 days after 8 January
  assert.match(booking(run).remarks[0]!, /Kothrud/);
});

test("a busy service is tried 3 more times with longer waits, then a person gets the run", async () => {
  const recovering = clinic(referral());
  failures = [503, 503, 503];
  assert.equal((await continueRun(startRun("r1", "note"), recovering.engine)).status, "awaiting_approval");
  assert.deepEqual(recovering.waits, [500, 1_000, 2_000]);

  const down = clinic(referral());
  const waiting = await continueRun(startRun("r1", "note"), down.engine);
  failures = [503, 503, 503, 503];
  const run = await continueRun(decided(waiting, { action: "approve" }), down.engine);
  assert.deepEqual([run.status, run.outcome?.code, down.appointments.length], ["handed_over", "MESSAGING_UNAVAILABLE", 1]);
  assert.match(run.outcome!.message, /already booked/);
});

test("a run can not go on forever, and a bug hands it to a person", async () => {
  const { engine, errors } = clinic(referral());
  assert.equal((await continueRun({ ...startRun("r1", "note"), stepsSinceDecision: 12 }, engine)).outcome?.code, "TOO_MANY_STEPS");
  assert.equal((await continueRun({ ...startRun("r1", "note"), tokensUsed: 50_000 }, engine)).outcome?.code, "TOO_MANY_TOKENS");
  assert.equal(errors.length, 0);

  const unapproved = { ...(await continueRun(startRun("r1", "note"), engine)), status: "running", step: "book" } as Run;
  const run = await continueRun(unapproved, engine);
  assert.deepEqual([run.outcome?.code, errors.length], ["UNEXPECTED_ERROR", 1]);
  assert.match(String(errors[0]), /needs an approved booking/);
});

test("the idempotency key does not depend on the order of the details", () => {
  const run = startRun("r1", "note");
  const key = idempotencyKey(run, "book", { slotId: "s1", patient: { a: 1, b: 2 } });
  assert.equal(idempotencyKey(run, "book", { patient: { b: 2, a: 1 }, slotId: "s1" }), key);
  assert.notEqual(idempotencyKey(run, "book", { slotId: "s2", patient: { a: 1, b: 2 } }), key);
  assert.notEqual(idempotencyKey(startRun("r2", "note"), "book", { slotId: "s1", patient: { a: 1, b: 2 } }), key);
});
