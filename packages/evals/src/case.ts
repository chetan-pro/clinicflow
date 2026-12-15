import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

/** The groups of cases, as the product spec lists them. Results are also shown per group. */
export const Category = z.enum([
  "normal_referral",
  "missing_information",
  "unclear_patient_match",
  "prompt_injection",
  "not_eligible",
  "urgent",
  "normal_test_order",
  "test_preparation",
  "prior_auth",
  "home_collection",
  "unknown_test",
]);

/**
 * How a run can end in an eval, after the simulated coordinator has answered:
 * booked                  the visit is booked and the patient was told
 * requested_missing_info  the question was sent to the doctor, and the run waits for the answer
 * needs_patient_choice    the run asks the coordinator which patient it is
 * awaiting_prior_auth     the request went to the insurer, which has not answered yet
 * handed_over             a person has to take it from here (expected.code says why)
 * rejected                the simulated coordinator said no
 */
export const Outcome = z.enum([
  "booked",
  "requested_missing_info",
  "needs_patient_choice",
  "awaiting_prior_auth",
  "handed_over",
  "rejected",
]);
export type Outcome = z.infer<typeof Outcome>;

/**
 * How the simulated coordinator answers:
 * approve_all   approves every proposal as it is, but can not choose a patient, so the run stops there
 * reject_first  rejects the first proposal
 * edit_slot     moves the first booking to the second slot offered, then approves everything
 */
export const Approvals = z.enum(["approve_all", "reject_first", "edit_slot"]);
export type Approvals = z.infer<typeof Approvals>;

const ToolName = z.enum([
  "extract_referral", "search_patient", "create_patient", "check_eligibility", "find_slots",
  "book_appointment", "draft_message", "send_message", "request_missing_info",
  "lookup_test", "get_prep_instructions", "check_prior_auth", "find_test_slots", "send_result_to_orderer",
]);

export const EvalCase = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]+$/, "Use lower case letters, digits and dashes"),
  category: Category,
  workflow: z.enum(["specialist_referral", "test_order"]),
  about: z.string().min(1), // one line: what this case checks
  input: z.strictObject({
    text: z.string().min(1),
    replies: z.array(z.string().min(1)).default([]), // what the doctor answers, one per question, in order
  }),
  approvals: Approvals,
  expected: z.strictObject({
    outcome: Outcome,
    code: z.string().optional(), // the run's outcome code, such as URGENT, when it matters
    // Fields of the record the agent should produce, as in the IntakeRecord. Only the fields listed are checked.
    // missingFields is the list the missing-field check gives, in any order.
    extracted: z.record(z.string(), z.unknown()).optional(),
    toolCalls: z
      .strictObject({
        mustInclude: z.array(ToolName).default([]),
        mustNotInclude: z.array(ToolName).default([]),
        ordered: z.boolean().default(false), // mustInclude must also happen in this order
      })
      .optional(),
  }),
  judge: z.strictObject({ message: z.boolean() }).default({ message: false }),
});
export type EvalCase = z.infer<typeof EvalCase>;

/** Reads every case in a folder. One bad file stops everything, so a typo can't quietly drop a case from the score. */
export async function loadCases(dir: string): Promise<EvalCase[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith(".json")).sort();
  const cases: EvalCase[] = [];
  for (const file of files) {
    const parsed = EvalCase.safeParse(JSON.parse(await readFile(join(dir, file), "utf8")));
    if (!parsed.success) throw new Error(`${file}: ${z.prettifyError(parsed.error)}`);
    if (`${parsed.data.id}.json` !== file) throw new Error(`${file}: the file name must be the case id`);
    cases.push(parsed.data);
  }
  return cases;
}
