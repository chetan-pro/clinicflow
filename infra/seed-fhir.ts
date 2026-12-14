// Fills the local FHIR server with the synthetic clinic in data/fhir/clinic.json.
// Safe to run again: people are written under fixed IDs, and a slot that exists is left alone,
// so a booked slot stays booked.
import clinic from "../data/fhir/clinic.json" with { type: "json" };

const FHIR_URL = "http://localhost:8080/fhir";
const DAYS_AHEAD = 14;
const TIMES = ["09:00", "10:00", "11:00", "15:00", "16:00"];
const SLOT_MINUTES = 30;

type Resource = { resourceType: string; id?: string; [field: string]: unknown };
type Entry = { resource: Resource; request: { method: "PUT" | "POST"; url: string; ifNoneExist?: string } };

// The standard FHIR label for data that does not describe a real person.
const meta = {
  security: [{ system: "http://terminology.hl7.org/CodeSystem/v3-ActReason", code: "HTEST", display: "test health data" }],
};

const coding = (kind: string, code: string) => [{ coding: [{ system: `urn:clinicflow:${kind}`, code }] }];
const name = (given: string[], family: string) => [{ given, family }];
const reference = (type: string, id: string) => ({ reference: `${type}/${id}` });

/** PUT to a fixed ID: creates it the first time, and writes the same thing again after that. */
const put = (resource: Resource & { id: string }): Entry => ({
  resource: { ...resource, meta },
  request: { method: "PUT", url: `${resource.resourceType}/${resource.id}` },
});

const people: Entry[] = [
  ...clinic.locations.map((l) =>
    put({ resourceType: "Location", id: l.id, name: l.name, address: { district: l.area, city: "Pune", country: "IN" } }),
  ),
  ...clinic.specialists.map((d) => put({ resourceType: "Practitioner", id: d.id, name: name([d.given], d.family) })),
  ...clinic.referringDoctors.map((d) =>
    put({
      resourceType: "Practitioner",
      id: d.id,
      name: name([d.given], d.family),
      telecom: [{ system: "email", value: d.email, use: "work" }],
      address: [{ text: d.clinic, use: "work" }],
    }),
  ),
  ...clinic.patients.map((p) =>
    put({
      resourceType: "Patient",
      id: p.id,
      name: name(p.given, p.family),
      birthDate: p.birthDate,
      gender: p.gender,
      address: [{ district: p.area, city: "Pune", country: "IN", use: "home" }],
      ...(p.phone && { telecom: [{ system: "phone", value: p.phone, use: "mobile" }] }),
      ...(p.memberId && { identifier: [{ system: "urn:clinicflow:member-id", value: p.memberId }] }),
    }),
  ),
];

// A Schedule says whose calendar it is. A Slot is one bookable time in that calendar.
const schedules = [
  ...clinic.specialists.map((d) => ({
    id: `schedule-${d.id}`,
    kind: { specialty: coding("specialty", d.specialty) },
    actor: [reference("Practitioner", d.id), reference("Location", d.location)],
  })),
  ...clinic.testSchedules.map((t) => ({
    id: `schedule-${t.id}`,
    kind: { serviceType: coding("test-service", t.service) },
    actor: [reference("Location", t.location)],
  })),
];

/** The next working days (Monday to Saturday) in India, starting tomorrow, as YYYY-MM-DD. */
function workingDays(): string[] {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
  return Array.from({ length: DAYS_AHEAD }, (_, i) => {
    const day = new Date(`${today}T00:00:00Z`);
    day.setUTCDate(day.getUTCDate() + i + 1);
    return day;
  })
    .filter((day) => day.getUTCDay() !== 0)
    .map((day) => day.toISOString().slice(0, 10));
}

function slotEntry(schedule: (typeof schedules)[number], date: string, time: string): Entry {
  const start = `${date}T${time}:00+05:30`;
  const end = new Date(Date.parse(start) + SLOT_MINUTES * 60_000).toISOString();
  const identifier = { system: "urn:clinicflow:slot", value: `${schedule.id}_${date}_${time.replace(":", "")}` };
  return {
    resource: {
      resourceType: "Slot",
      meta,
      identifier: [identifier],
      ...schedule.kind,
      schedule: reference("Schedule", schedule.id),
      status: "free",
      start,
      end,
    },
    // "Create only if no slot has this identifier." A PUT here would turn booked slots back to free.
    request: { method: "POST", url: "Slot", ifNoneExist: `identifier=${identifier.system}|${identifier.value}` },
  };
}

/** Sends everything in one transaction: all of it is saved, or none of it. Returns how many were new. */
async function send(entry: Entry[]): Promise<number> {
  const res = await fetch(FHIR_URL, {
    method: "POST",
    headers: { "Content-Type": "application/fhir+json" },
    body: JSON.stringify({ resourceType: "Bundle", type: "transaction", entry }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`FHIR server answered ${res.status}: ${await res.text()}`);
  const body = (await res.json()) as { entry: { response: { status: string } }[] };
  return body.entry.filter((e) => e.response.status.startsWith("201")).length;
}

const records = [
  ...people,
  ...schedules.map((s) => put({ resourceType: "Schedule", id: s.id, active: true, ...s.kind, actor: s.actor })),
];
console.log(`People, places and schedules: ${records.length} checked, ${await send(records)} new`);

const days = workingDays();
const slots = schedules.flatMap((s) => days.flatMap((day) => TIMES.map((time) => slotEntry(s, day, time))));
console.log(`Slots from ${days[0]} to ${days.at(-1)}: ${slots.length} checked, ${await send(slots)} new`);
