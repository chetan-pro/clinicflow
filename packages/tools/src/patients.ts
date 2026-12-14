import { z } from "zod";
import { escapeSearchValue, type FhirClient } from "./fhir.ts";
import type { PatientRef } from "./intake.ts";
import type { ToolResult } from "./result.ts";

// Every field can be absent on a real FHIR record.
const FhirPatient = z.object({
  id: z.string(),
  name: z.array(z.object({ given: z.array(z.string()).default([]), family: z.string().default("") })).default([]),
  birthDate: z.string().optional(),
  telecom: z.array(z.object({ system: z.string().optional(), value: z.string().optional() })).default([]),
  identifier: z.array(z.object({ system: z.string().optional(), value: z.string().optional() })).default([]),
});

export type PatientCandidate = {
  fhirId: string;
  name: string;
  birthDate: string | null;
  insuranceMemberId: string | null;
  matchScore: number;
};

// Two of the three main details must agree, so a shared surname alone is never a match.
const MIN_SCORE = 0.6;
const WEIGHTS = { birthDate: 0.4, familyName: 0.3, givenName: 0.3 };
const CLOSE_SPELLING = 0.8;
const PHONE_DIFFERS_PENALTY = 0.1;

/**
 * Finds patients who could be the person in the note, best match first.
 * It only reports how well each one fits. It does not decide who the patient is.
 */
export async function searchPatient(
  fhir: FhirClient,
  wanted: Pick<PatientRef, "givenName" | "familyName" | "birthDate" | "phone">,
): Promise<ToolResult<PatientCandidate[]>> {
  // The first search still finds a misspelled name, the second a wrong birth date.
  const searches = await Promise.all([
    fhir.search("Patient", [["birthdate", wanted.birthDate]], { allPages: true }),
    fhir.search(
      "Patient",
      [
        ["family", escapeSearchValue(wanted.familyName)],
        ["given", escapeSearchValue(firstWord(wanted.givenName))],
      ],
      { allPages: true },
    ),
  ]);

  const found = new Map<string, z.infer<typeof FhirPatient>>();
  for (const search of searches) {
    if (!search.ok) return search;
    for (const patient of z.array(FhirPatient).parse(search.data)) found.set(patient.id, patient);
  }

  const candidates = [...found.values()]
    .map((patient) => ({
      fhirId: patient.id,
      name: [...(patient.name[0]?.given ?? []), patient.name[0]?.family ?? ""].join(" ").trim(),
      birthDate: patient.birthDate ?? null,
      insuranceMemberId: patient.identifier.find((i) => i.system === "urn:clinicflow:member-id")?.value ?? null,
      matchScore: score(patient, wanted),
    }))
    .filter((c) => c.matchScore >= MIN_SCORE)
    .sort((a, b) => b.matchScore - a.matchScore);
  return { ok: true, data: candidates };
}

function score(patient: z.infer<typeof FhirPatient>, wanted: Parameters<typeof searchPatient>[1]): number {
  const name = patient.name[0];
  let total = patient.birthDate === wanted.birthDate ? WEIGHTS.birthDate : 0;
  total += WEIGHTS.familyName * similarity(name?.family ?? "", wanted.familyName);
  // Compare first names only: one side often leaves out the middle name.
  total += WEIGHTS.givenName * similarity(name?.given[0] ?? "", firstWord(wanted.givenName));

  // A different phone lowers the score a little, because people change numbers.
  const phones = patient.telecom.filter((t) => t.system === "phone").map((t) => phoneDigits(t.value ?? ""));
  if (wanted.phone && phones.length > 0 && !phones.includes(phoneDigits(wanted.phone))) {
    total -= PHONE_DIFFERS_PENALTY;
  }
  return Math.round(total * 100) / 100;
}

/** 1 for the same name, a little less for one letter different, 0 for anything else. */
function similarity(a: string, b: string): number {
  const [x, y] = [lettersOnly(a), lettersOnly(b)];
  if (x === "" || y === "") return 0;
  if (x === y) return 1;
  return Math.min(x.length, y.length) >= 4 && isOneEditApart(x, y) ? CLOSE_SPELLING : 0;
}

/** True if adding, removing or changing one letter turns one word into the other. */
function isOneEditApart(a: string, b: string): boolean {
  if (a.length > b.length) [a, b] = [b, a];
  if (b.length - a.length > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return a.length === b.length ? a.slice(i + 1) === b.slice(i + 1) : a.slice(i) === b.slice(i + 1);
}

const firstWord = (name: string) => name.trim().split(/\s+/)[0] ?? "";
const lettersOnly = (name: string) => name.normalize("NFD").toLowerCase().replace(/[^\p{L}]/gu, "");
const phoneDigits = (phone: string) => phone.replace(/\D/g, "").slice(-10);
