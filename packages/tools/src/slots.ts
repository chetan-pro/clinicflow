import { z } from "zod";
import { slotServiceFor } from "./catalog.ts";
import { escapeSearchValue, type FhirReader, type SearchParams } from "./fhir.ts";
import type { Specialty } from "./intake.ts";
import type { ToolResult } from "./result.ts";

const CLINIC_UTC_OFFSET = "+05:30";
const MAX_SLOTS = 5;

const Reference = z.object({ reference: z.string() });
const Slot = z.object({ resourceType: z.literal("Slot"), id: z.string(), start: z.string(), schedule: Reference });
const Schedule = z.object({ resourceType: z.literal("Schedule"), id: z.string(), actor: z.array(Reference) });
const Practitioner = z.object({
  resourceType: z.literal("Practitioner"),
  id: z.string(),
  name: z.array(z.object({ given: z.array(z.string()), family: z.string() })).min(1),
});
const Location = z.object({ resourceType: z.literal("Location"), id: z.string(), name: z.string() });
const SlotSearchResult = z.array(z.discriminatedUnion("resourceType", [Slot, Schedule, Practitioner, Location]));

type Window = {
  from: string;
  to: string;
  location?: string;
  /** Only slots that start between these clinic times (HH:MM), both included. */
  hours?: { from: string; to: string };
};

export type FreeSlot = { slotId: string; start: string; practitioner: string; location: string };

/** Finds the earliest free slots for a specialty. `from` and `to` are clinic dates (YYYY-MM-DD), both included. */
export async function findSlots(
  fhir: FhirReader,
  wanted: Window & { specialty: z.infer<typeof Specialty> },
): Promise<ToolResult<FreeSlot[]>> {
  const search = await searchFreeSlots(fhir, ["specialty", wanted.specialty], wanted, wanted.specialty);
  if (!search.ok) return search;
  const slots = search.data.map(({ slotId, start, practitioner, location }) => {
    if (!practitioner) throw new Error(`Slot ${slotId} has no doctor on its schedule`);
    return { slotId, start, practitioner, location };
  });
  return { ok: true, data: slots };
}

export type FreeTestSlot = { slotId: string; start: string; place: string };

/** Finds the earliest free slots for a test, at a centre or as a home visit if the catalog allows it. */
export async function findTestSlots(
  fhir: FhirReader,
  wanted: Window & { testCode: string; homeCollection: boolean },
): Promise<ToolResult<FreeTestSlot[]>> {
  const service = slotServiceFor(wanted.testCode, wanted.homeCollection);
  if (!service.ok) return service;
  const what = wanted.homeCollection ? "home collection" : wanted.testCode;
  const search = await searchFreeSlots(fhir, ["service-type", service.data], wanted, what);
  if (!search.ok) return search;
  const slots = search.data.map(({ slotId, start, location }) => ({
    slotId,
    start,
    place: wanted.homeCollection ? "Patient's home" : location,
  }));
  return { ok: true, data: slots };
}

const timeFormat = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" });
const clinicTime = (start: string) => timeFormat.format(new Date(start)); // such as "15:00"

async function searchFreeSlots(
  fhir: FhirReader,
  filter: SearchParams[number],
  wanted: Window,
  what: string,
): Promise<ToolResult<{ slotId: string; start: string; practitioner: string | null; location: string }[]>> {
  // Never offer a time that has already passed. HAPI accepts only one lower limit on start, so send the later one.
  const firstDay = new Date(`${wanted.from}T00:00:00${CLINIC_UTC_OFFSET}`);
  const earliest = new Date(Math.max(firstDay.getTime(), Date.now()));
  const params: SearchParams = [
    ["status", "free"],
    filter,
    ["start", `ge${earliest.toISOString()}`],
    ["start", `le${wanted.to}T23:59:59${CLINIC_UTC_OFFSET}`],
    ["_sort", "start"],
    // FHIR can not search by time of day, so with `hours` we fetch every slot and choose here.
    ["_count", String(wanted.hours ? 200 : MAX_SLOTS)],
    // Bring back the calendar, doctor and place in the same answer.
    ["_include", "Slot:schedule"],
    ["_include:iterate", "Schedule:actor"],
  ];
  if (wanted.location) {
    params.push(["schedule.actor:Location.name:contains", escapeSearchValue(wanted.location)]);
  }

  const search = await fhir.search("Slot", params, { allPages: wanted.hours !== undefined });
  if (!search.ok) return search;

  const resources = SlotSearchResult.parse(search.data);
  const byReference = new Map(resources.map((r) => [`${r.resourceType}/${r.id}`, r]));
  const inHours = ({ start }: { start: string }) =>
    !wanted.hours || (clinicTime(start) >= wanted.hours.from && clinicTime(start) <= wanted.hours.to);
  const found = resources.filter((r) => r.resourceType === "Slot").filter(inHours).slice(0, MAX_SLOTS);
  const slots = found.map((slot) => {
    const schedule = byReference.get(slot.schedule.reference);
    const actors =
      schedule?.resourceType === "Schedule" ? schedule.actor.map((a) => byReference.get(a.reference)) : [];
    const doctor = actors.find((a) => a?.resourceType === "Practitioner");
    const place = actors.find((a) => a?.resourceType === "Location");
    if (!place) throw new Error(`Slot ${slot.id} has no location on its schedule`);
    const practitioner = doctor ? [...doctor.name[0]!.given, doctor.name[0]!.family].join(" ") : null;
    return { slotId: slot.id, start: slot.start, practitioner, location: place.name };
  });

  if (slots.length === 0) {
    const where = wanted.location ? ` at "${wanted.location}"` : "";
    const when = wanted.hours ? ` between ${wanted.hours.from} and ${wanted.hours.to}` : "";
    return {
      ok: false,
      error: {
        code: "NO_SLOTS",
        retryable: false,
        message: `No free ${what} slots${where} from ${wanted.from} to ${wanted.to}${when}`,
      },
    };
  }
  return { ok: true, data: slots };
}
