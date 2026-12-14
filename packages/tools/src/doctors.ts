import { z } from "zod";
import { escapeSearchValue, type FhirReader } from "./fhir.ts";
import type { ToolResult } from "./result.ts";

const FhirPractitioner = z.object({
  id: z.string(),
  name: z.array(z.object({ given: z.array(z.string()).default([]), family: z.string().default("") })).default([]),
  address: z.array(z.object({ text: z.string().optional() })).default([]),
});

const TITLES = new Set(["dr", "doctor", "prof", "professor"]);
const words = (text: string) => text.toLowerCase().split(/[^\p{L}']+/u).filter(Boolean);

/**
 * Finds the FHIR ID of the doctor who sent the note, from the name and clinic it gives.
 * Both must match exactly one doctor on record. Nothing written in the note can add a new recipient.
 */
export async function findSendingDoctor(
  fhir: FhirReader,
  doctor: { name: string; clinic: string },
): Promise<ToolResult<{ fhirId: string }>> {
  const name = words(doctor.name).filter((word) => !TITLES.has(word));
  const family = name.at(-1);
  if (!family) return notOnRecord("doctor");

  const search = await fhir.search("Practitioner", [["family", escapeSearchValue(family)]], { allPages: true });
  if (!search.ok) return search;

  const matches = z.array(FhirPractitioner).parse(search.data).filter((p) => {
    const onRecord = p.name[0];
    const sameFamily = onRecord?.family.toLowerCase() === family;
    // "Dr. Mehta" is enough, but "Dr. Asha Mehta" must not match Dr. Sameer Mehta. "S. Mehta" may.
    const given = name.length > 1 ? name[0]! : "";
    const sameGiven =
      given.length > 1 ? onRecord?.given[0]?.toLowerCase() === given : onRecord?.given[0]?.toLowerCase().startsWith(given);
    const sameClinic = p.address.some((a) => words(a.text ?? "").join(" ") === words(doctor.clinic).join(" "));
    return sameFamily && sameGiven && sameClinic;
  });
  return matches.length === 1 ? { ok: true, data: { fhirId: matches[0]!.id } } : notOnRecord("doctor");
}

export function notOnRecord(who: "doctor" | "patient"): ToolResult<never> {
  return {
    ok: false,
    error: {
      code: "RECIPIENT_NOT_ON_RECORD",
      retryable: false,
      message: `This ${who} is not on record, or the record has no contact details`,
    },
  };
}
