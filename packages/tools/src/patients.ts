import { z } from "zod";
import { escapeSearchValue, type FhirClient, type FhirReader, findByKey, keyIdentifier, keyQuery } from "./fhir.ts";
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

const MEMBER_ID_SYSTEM = "urn:clinicflow:member-id";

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
  fhir: FhirReader,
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
      insuranceMemberId: patient.identifier.find((i) => i.system === MEMBER_ID_SYSTEM)?.value ?? null,
      matchScore: score(patient, wanted),
    }))
    .filter((c) => c.matchScore >= MIN_SCORE)
    .sort((a, b) => b.matchScore - a.matchScore);
  return { ok: true, data: candidates };
}

// Same birth date, and both names the same or one letter apart, even with a different phone (0.78 or more).
const SAME_PERSON_SCORE = 0.75;

/**
 * Creates a patient record, once per idempotency key. It refuses if the person seems to be on record already:
 * two records for one person split their history, so a coordinator has to look.
 */
export async function createPatient(
  fhir: FhirClient,
  patient: PatientRef,
  idempotencyKey: string,
): Promise<ToolResult<{ fhirId: string }>> {
  const similar = await searchPatient(fhir, patient);
  if (!similar.ok) return similar;
  if (similar.data.some((c) => c.matchScore >= SAME_PERSON_SCORE)) return ownRecordOrDuplicate(fhir, idempotencyKey);

  const saved = await fhir.transaction([
    {
      resource: {
        resourceType: "Patient",
        identifier: [
          keyIdentifier(idempotencyKey),
          ...(patient.insuranceMemberId ? [{ system: MEMBER_ID_SYSTEM, value: patient.insuranceMemberId }] : []),
        ],
        name: [{ given: patient.givenName.split(/\s+/), family: patient.familyName }],
        birthDate: patient.birthDate,
        ...(patient.phone && { telecom: [{ system: "phone", value: patient.phone }] }),
      },
      request: { method: "POST", url: "Patient", ifNoneExist: keyQuery(idempotencyKey) },
    },
  ]);
  if (saved.ok) return { ok: true, data: { fhirId: saved.data[0]! } };
  return saved.error.code === "FHIR_CONFLICT" ? ownRecordOrDuplicate(fhir, idempotencyKey) : saved;
}

/** Somebody like this is on record. If an earlier try of this same request made the record, that is success. */
async function ownRecordOrDuplicate(fhir: FhirReader, idempotencyKey: string): Promise<ToolResult<{ fhirId: string }>> {
  const own = await findByKey(fhir, "Patient", idempotencyKey);
  if (!own.ok) return own;
  if (own.data) return { ok: true, data: { fhirId: FhirPatient.parse(own.data).id } };
  return {
    ok: false,
    error: { code: "DUPLICATE", retryable: false, message: "This person seems to be on record already" },
  };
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
