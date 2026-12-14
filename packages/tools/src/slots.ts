import { z } from "zod";
import { escapeSearchValue, type FhirClient, type SearchParams } from "./fhir.ts";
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

export type FreeSlot = { slotId: string; start: string; practitioner: string; location: string };

/** Finds the earliest free slots for a specialty. `from` and `to` are clinic dates (YYYY-MM-DD), both included. */
export async function findSlots(
  fhir: FhirClient,
  wanted: { specialty: z.infer<typeof Specialty>; from: string; to: string; location?: string },
): Promise<ToolResult<FreeSlot[]>> {
  // Never offer a time that has already passed. HAPI accepts only one lower limit on start, so send the later one.
  const firstDay = new Date(`${wanted.from}T00:00:00${CLINIC_UTC_OFFSET}`);
  const earliest = new Date(Math.max(firstDay.getTime(), Date.now()));
  const params: SearchParams = [
    ["status", "free"],
    ["specialty", wanted.specialty],
    ["start", `ge${earliest.toISOString()}`],
    ["start", `le${wanted.to}T23:59:59${CLINIC_UTC_OFFSET}`],
    ["_sort", "start"],
    ["_count", String(MAX_SLOTS)],
    // Bring back the calendar, doctor and place in the same answer.
    ["_include", "Slot:schedule"],
    ["_include:iterate", "Schedule:actor"],
  ];
  if (wanted.location) {
    params.push(["schedule.actor:Location.name:contains", escapeSearchValue(wanted.location)]);
  }

  const search = await fhir.search("Slot", params);
  if (!search.ok) return search;

  const resources = SlotSearchResult.parse(search.data);
  const byReference = new Map(resources.map((r) => [`${r.resourceType}/${r.id}`, r]));
  const slots = resources.filter((r) => r.resourceType === "Slot").map((slot): FreeSlot => {
    const schedule = byReference.get(slot.schedule.reference);
    const actors =
      schedule?.resourceType === "Schedule" ? schedule.actor.map((a) => byReference.get(a.reference)) : [];
    const doctor = actors.find((a) => a?.resourceType === "Practitioner");
    const place = actors.find((a) => a?.resourceType === "Location");
    if (!doctor || !place) throw new Error(`Slot ${slot.id} has no doctor or no location on its schedule`);
    return {
      slotId: slot.id,
      start: slot.start,
      practitioner: [...doctor.name[0]!.given, doctor.name[0]!.family].join(" "),
      location: place.name,
    };
  });

  if (slots.length === 0) {
    const where = wanted.location ? ` at "${wanted.location}"` : "";
    return {
      ok: false,
      error: {
        code: "NO_SLOTS",
        retryable: false,
        message: `No free ${wanted.specialty} slots${where} from ${wanted.from} to ${wanted.to}`,
      },
    };
  }
  return { ok: true, data: slots };
}
