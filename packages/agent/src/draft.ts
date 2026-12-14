import type { ToolResult } from "@clinicflow/tools/result";
import { z } from "zod";
import { ask, type Model } from "./model.ts";

export type Visit = {
  patientGivenName: string;
  what: string; // "cardiology appointment" or the test's name
  start: string; // the slot's start time
  place: string;
  practitioner: string | null; // tests have no named person
};

const INSTRUCTIONS = `You write a short confirmation message from a clinic's front desk to a patient whose visit is booked.

Rules:
- Use every value in the visit details exactly as it is written there, including the date and time.
- Two to four short, warm and plain sentences. No subject line and no signature.
- Add nothing that is not in the visit details. No medical advice, no preparation instructions, no phone numbers, no links.`;

const whenFormat = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Kolkata",
  weekday: "long",
  day: "numeric",
  month: "long",
  year: "numeric",
});
const timeFormat = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Kolkata", hour: "numeric", minute: "2-digit" });

/**
 * Drafts the confirmation for the coordinator to approve. The model writes only the wording. Code checks that every
 * fact is in it and no other number is, and adds the preparation text itself, word for word from the catalog.
 */
export async function draftMessage(
  model: Model,
  visit: Visit,
  prepText: string | null,
): Promise<ToolResult<{ text: string }>> {
  const start = new Date(visit.start);
  const facts = {
    patient: visit.patientGivenName,
    visit: visit.what,
    date: whenFormat.format(start).replace(",", ""),
    time: timeFormat.format(start).replace(/\s/g, " "), // some versions put a special space before AM
    place: visit.place,
    ...(visit.practitioner && { with: visit.practitioner }),
  };
  const draft = await ask(model, {
    instructions: INSTRUCTIONS,
    input: JSON.stringify(facts, null, 2),
    schema: messageAbout(Object.values(facts)),
  });
  if (!draft.ok) return draft;
  const text = prepText ? `${draft.data}\n\nHow to prepare: ${prepText}` : draft.data;
  return { ok: true, data: { text } };
}

const numbersIn = (text: string): string[] => text.match(/\d+/g) ?? [];

function messageAbout(facts: string[]) {
  const allowed = new Set(facts.flatMap(numbersIn));
  return z
    .string()
    .trim()
    .min(1)
    .max(600)
    .superRefine((text, check) => {
      for (const fact of facts) {
        if (!text.toLowerCase().includes(fact.toLowerCase())) {
          check.addIssue({ code: "custom", message: `It must contain "${fact}" exactly` });
        }
      }
      for (const number of numbersIn(text)) {
        if (!allowed.has(number)) check.addIssue({ code: "custom", message: `${number} is not in the visit details` });
      }
      if (/https?:|www\.|@/i.test(text)) {
        check.addIssue({ code: "custom", message: "It must not contain a link or an email address" });
      }
    });
}
